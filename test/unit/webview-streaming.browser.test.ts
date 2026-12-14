// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Requires Chromium: TEST_FILTER=webview-streaming.browser npm run test:unit (override with CHROMIUM_BIN).
import assert from "node:assert/strict";
import { once } from "node:events";
import * as fs from "node:fs";
import { createServer } from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { copyBrowserWebview, driveBrowser, readBrowserResult, type BrowserStep } from "../browser-result";
import { rpcFrameNames } from "./event-output-cases";
import { representativeTranscriptFixture, type TranscriptPresentationFixture } from "../fixtures/transcript-presentation";
import type { ReadEvidenceSettings, ToolEvidenceSettings } from "../../src/shared/webview";

import type { VscodeButton, VscodeTextarea, VscodeTextfield } from "@vscode-elements/elements";

const tinyPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf1sAAAAASUVORK5CYII=";
const scenarioTimeoutMs = 5_000;

function chromium(): string {
	if (process.env.CHROMIUM_BIN) return process.env.CHROMIUM_BIN;
	const names = process.platform === "win32" ? ["chrome.exe", "chromium.exe"] : ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable"];
	const candidates = (process.env.PATH ?? "").split(path.delimiter).flatMap(dir => names.map(name => path.join(dir, name)));
	candidates.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium");
	for (const base of [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA]) {
		if (base) candidates.push(path.join(base, "Google", "Chrome", "Application", "chrome.exe"));
	}
	const executable = candidates.find(candidate => {
		try { fs.accessSync(candidate, fs.constants.X_OK); return true; } catch { return false; }
	});
	assert.ok(executable, "Chromium is required; set CHROMIUM_BIN to its executable (no test skip).");
	return executable;
}

async function browserAssertions(invalidNestedTypes: readonly string[], tinyPng: string, remoteImageUrl: string, scenarioTimeoutMs: number): Promise<void> {
	type Data = Record<string, unknown>;
	const results: { name: string; error?: string }[] = [];
	const frames = Reflect.get(window, "testFrames") as Map<number, FrameRequestCallback>;
	const posted = Reflect.get(window, "testPosted") as Data[];
	const focusBorder = "rgb(88, 166, 255)";
	document.documentElement.style.setProperty("--vscode-focusBorder", "#58a6ff");
	let sequence = 0;
	let conversationId = "";
	function resetFixture(overrides: Data = {}, drain = true): void {
		window.dispatchEvent(new MessageEvent("message", { data: {
			type: "reset", conversationId, messages: [], state: null, changes: [], diffGeneration: 0, inlineDiffSources: [],
			inflight: null, runningTools: [], presentation: { statuses: {}, widgets: {} }, subagents: [], runtimeEvents: [], ...overrides,
		} }));
		if (drain) flush();
	}
	function check(condition: unknown, message: string): asserts condition {
		if (!condition) throw new Error(message);
	}
	function equal(actual: unknown, expected: unknown, message: string): void {
		check(actual === expected, `${message}: expected ${String(expected).slice(0, 120)}, received ${String(actual).slice(0, 120)}`);
	}
	function element<T extends HTMLElement = HTMLElement>(selector: string, scope: ParentNode = document): T {
		const found = scope.querySelector<T>(selector);
		if (found instanceof HTMLPreElement && !found.textContent) {
			const details = found.closest("details");
			if (details) { details.open = true; details.dispatchEvent(new Event("toggle")); }
		}
		check(found, `Missing ${selector}`);
		return found;
	}
	function advanceFrame(): void {
		const callbacks = [...frames.values()];
		frames.clear();
		for (const callback of callbacks) callback(0);
	}
	function flush(): void {
		let iterations = 0;
		while (frames.size) {
			check(++iterations < 100, "Renderer failed to settle");
			advanceFrame();
		}
	}
	async function settle(): Promise<void> {
		const paint = Reflect.get(window, "testPaint") as (callback: FrameRequestCallback) => void;
		for (let i = 0; i < 20; i++) {
			await new Promise<void>(resolve => paint(() => resolve()));
			flush();
			const find = document.querySelector('.find-status');
			if (!/^(Searching|Showing)/.test(find?.textContent ?? '') && !document.querySelector('.find-bar vscode-button[title="Render earlier messages so their matches can be shown"][disabled]:not(.hidden)')) return;
		}
		throw new Error('Find did not settle');
	}
	function event(ev: Data, drain = true): void {
		window.dispatchEvent(new MessageEvent("message", { data: { type: "event", ev } }));
		if (drain) flush();
	}
	function configureEvidence(toolEvidence?: ToolEvidenceSettings, readEvidence?: ReadEvidenceSettings): void {
		window.dispatchEvent(new MessageEvent("message", { data: { type: "chatConfig", toolCardsCollapsed: true, sendWhileBusy: "steer", settingDefaults: {}, toolEvidence, readEvidence } }));
		flush();
	}
	const allEvidence = { showCompleteArguments: true, showRawResultEvidence: true };
	const cases: Array<{ name: string; scenario: () => void | Promise<void> }> = [];
	function run(name: string, scenario: () => void | Promise<void>): void { cases.push({ name, scenario }); }
	async function updated(): Promise<void> {
		await Promise.all([...document.querySelectorAll<VscodeButton | VscodeTextarea | VscodeTextfield>("vscode-button, vscode-textarea, vscode-textfield")].map(control => control.updateComplete));
		await Promise.resolve();
	}
	function owner() {
		const id = `StreamWorker${++sequence}`;
		event({ type: "subagent_lifecycle", payload: { id, status: "started", agent: "task" } });
		const launch = element<HTMLDetailsElement>(`.transcript > .subagent[data-agent-id="${id}"]`);
		check(element(".task-name-pill", launch).textContent === `Task: ${id}` && !launch.open, `Expected closed launch for ${id}`);
		const rows = `.transcript > .sa-entry[data-agent-id="${id}"]`;
		return { id, get launch() { return document.querySelector<HTMLDetailsElement>(`.transcript > .subagent[data-agent-id="${id}"]`) ?? launch; }, rows, raw: (ev: Data) => event({ type: "subagent_event", payload: { id, event: ev } }) };
	}
	function assistant(text: string, content?: Data[]): Data {
		return { role: "assistant", timestamp: ++sequence, content: content ?? [{ type: "text", text }] };
	}
	function card(id: string): HTMLDetailsElement {
		return element<HTMLDetailsElement>(`[data-tool-call-id="${id}"]`);
	}
	async function toggleCard(current: HTMLDetailsElement): Promise<void> {
		const toggled = Promise.withResolvers<void>();
		current.addEventListener("toggle", () => toggled.resolve(), { once: true });
		element(":scope > summary", current).click();
		await toggled.promise;
	}
	function toolLanguageIcon(current: HTMLDetailsElement, toolName: string, language: string): void {
		const name = element(":scope > summary .tname", current);
		const status = element(":scope > summary .card-icon", current);
		check(status.compareDocumentPosition(name) & Node.DOCUMENT_POSITION_FOLLOWING, "Tool status precedes the name and language icon");
		const icons = name.querySelectorAll<HTMLElement>('[role="img"]');
		const [icon] = icons;
		check(icons.length === 1 && icon, `${language}: expected exactly one language icon`);
		const label = name.firstChild;
		check(label?.nodeType === Node.TEXT_NODE && label.textContent?.trim() === toolName && label.nextSibling === icon, `${language}: the icon immediately follows the tool name`);
		equal(icon.getAttribute("aria-label"), language, "Language icon has an accessible name");
		equal(icon.title, language, "Language icon has a matching tooltip");
		check(!icon.closest('[aria-hidden="true"]'), "Language icon is exposed to assistive technology");
		const bounds = icon.querySelector("svg")?.getBoundingClientRect();
		check(bounds && bounds.width > 0 && bounds.height > 0, "Language icon renders an SVG");
	}
	function toolStatus(current: HTMLDetailsElement, state: "pending" | "running" | "partial" | "warning" | "error" | "done", label: string): void {
		const tone = { pending: "pending", running: "busy", partial: "warning", warning: "warning", error: "error", done: "completed" }[state];
		const status = element(`:scope > summary .card-icon[data-tone="${tone}"]`, current);
		equal(status.getAttribute("aria-label"), label, "Tool status has an accessible name");
		equal(status.title, label, "Tool status has a matching tooltip");
		check(!status.closest('[aria-hidden="true"]'), "Tool icon status is exposed to assistive technology");
		const glyph = status.querySelector("svg");
		check(glyph && glyph.getBoundingClientRect().width === 16 && glyph.getBoundingClientRect().height === 16, "Tool identity icon is visible at 16×16");
		const visibility = { opacityProperty: true, visibilityProperty: true };
		const outcome = current.querySelector<HTMLElement>(":scope > summary .tool-outcome");
		if (label.startsWith("Interrupted") || label === "No final result received") {
			check(outcome && outcome.checkVisibility(visibility) && !outcome.classList.contains("status-pill"), "Exceptional outcome is visible plain text, not a pill");
			equal(outcome.textContent, label, "Exceptional outcome explains the warning");
		} else if (state === "pending" || state === "running" || state === "partial" || state === "done") {
			check(!outcome?.checkVisibility(visibility), "Routine lifecycle states do not show an outcome label");
		}
	}
	function copy(scope: ParentNode, expected: string, title = "Copy raw output"): void {
		const before = posted.length;
		element<VscodeButton>(`vscode-button[title="${title}"]`, scope).click();
		checkCopy(before, expected);
	}
	function checkCopy(before: number, expected: string): void {
		equal(posted.length, before + 1, "Copy must reach the host once");
		equal(posted.at(-1)?.type, "copy", "Copy transport type");
		equal(posted.at(-1)?.text, expected, "Copied output must be complete");
	}
	function visibleSourceLineCount(source: HTMLElement, pane: HTMLElement, label: string): number {
		const range = document.createRange();
		range.selectNodeContents(source);
		const rects = [...range.getClientRects()];
		const bounds = pane.getBoundingClientRect();
		check(rects.length && rects.every(rect => rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1
			&& rect.top >= bounds.top - 1 && rect.bottom <= bounds.bottom + 1), `${label}: all text, including the last line, fits inside the source pane`);
		check(pane.scrollWidth <= pane.clientWidth + 1 && pane.scrollHeight <= pane.clientHeight + 1, `${label}: the source pane does not need its own scrolling`);
		return new Set(rects.map(rect => rect.top)).size;
	}
	run("background output batches keep literal matches grouped under their task owner", () => {
		const owned = owner();
		const raw = "<system-notice>Long model-facing command</system-notice>";
		owned.raw({ type: "message_end", messageId: "match-batch", message: {
			role: "custom", customType: "async-notify", display: true, content: raw,
			details: { reports: [
				{ id: "preview", type: "service", pattern: "ready", lines: ["  <ready>", "\t[status](https://example.invalid)"], running: true, omitted: 0, stopped: false },
				{ id: "bg_21", type: "bash", pattern: "snapshot", lines: ["snapshot saved"], running: false, omitted: 1, stopped: true },
			] },
		} });
		const notice = element<HTMLDetailsElement>(`${owned.rows} .async-notify-card`);
		const header = element(":scope > summary", notice);
		check(!notice.open && header.innerText.includes("2 sources") && !notice.innerText.includes("snapshot saved"), "The collapsed batch must show the count, not output");
		equal(element(".task-name-pill", header).textContent, `Task: ${owned.id}`, "Only the containing task owns the notice");
		header.click();
		const reports = notice.querySelectorAll<HTMLElement>(".async-notify-report");
		check(reports[0].innerText.includes("preview · Running") && reports[1].innerText.includes("bg_21 · Ended"), "Each source must keep its own status in received order");
		equal(element("pre", reports[0]).textContent, "  <ready>\n\t[status](https://example.invalid)", "Matches must retain their whitespace and markup literally");
		check(!notice.querySelector("a, ready") && reports[1].innerText.includes("1 matching line omitted") && reports[1].innerText.includes("Further match notices suppressed"), "Omission and notification suppression must not be lost");
		copy(element(".async-notify-evidence", notice), raw, "Copy exact received text");
	});
	run("older background notices show literal text only when display is enabled", () => {
		const raw = "<system-notice>\n  Legacy match **as received**\n</system-notice>";
		const message = { role: "custom", customType: "async-notify", content: [{ type: "text", text: raw }] };
		const before = document.querySelectorAll(".transcript > .async-notify-card").length;
		event({ type: "message_end", messageId: "hidden-match", message: { ...message, display: false } });
		equal(document.querySelectorAll(".transcript > .async-notify-card").length, before, "Hidden notices must not appear");
		event({ type: "message_end", messageId: "legacy-match", message: { ...message, display: true } });
		const notice = [...document.querySelectorAll<HTMLDetailsElement>(".transcript > .async-notify-card")].at(-1)!;
		element(":scope > summary", notice).click();
		equal(element("pre", notice).textContent, raw, "The legacy body must be shown directly and literally");
	});

	const large = `BEGIN ${"all received bytes ".repeat(9_000)} END`;
	// Valid PNG bytes, with trailing data beyond the old output thresholds.
	const imageData = btoa(atob(tinyPng) + "\0".repeat(150_000));
	const image = { type: "image", mimeType: "image/png", data: imageData, alt: "Complete received PNG" };
	const variants = ["start", "text_start", "text_delta", "text_end", "thinking_start", "thinking_delta", "thinking_end", "toolcall_start", "toolcall_delta", "toolcall_end", "image_end", "done", "error"] as const;
	for (const nested of [false, true]) {
		for (const variant of variants) {
			run(`${nested ? "nested" : "root"} message_update assistant ${variant}: complete full-message projection`, () => {
				configureEvidence({ unregistered_projection: { showCompleteArguments: true } });
				const owned = nested ? owner() : undefined;
				const send = owned?.raw ?? event;
				const id = `assistant-${++sequence}`;
				const toolId = `projected-${++sequence}`;
				const text = `${variant} ${large}`;
				const thinking = `Reasoning ${variant} ${large}`;
				const args = { query: `Arguments ${large}` };
				const message = assistant(text, [{ type: "text", text }, { type: "thinking", thinking }, { type: "toolCall", id: toolId, name: "unregistered_projection", arguments: args }, image]);
				const delta = { type: variant, partial: message, message, error: message, contentIndex: variant.startsWith("thinking") ? 1 : variant.startsWith("toolcall") ? 2 : variant === "image_end" ? 3 : 0, delta: "DO NOT RENDER THIS REDUNDANT DELTA", content: text, toolCall: { id: toolId, name: "unregistered_projection", arguments: args }, reason: variant === "error" ? "error" : "stop" };
				send({ type: "message_update", messageId: id, message, assistantMessageEvent: delta });
				const scope = owned ? element(`${owned.rows}[data-entry-id="message:assistant:${id}"]`) : Array.from(document.querySelectorAll<HTMLElement>(".transcript > .msg.assistant:not(.sa-entry)")).at(-1);
				check(scope, "Full assistant snapshot did not render");
				equal(element(".blocks > .md > p", scope).textContent, text, "Complete text projection");
				equal(element(".thinking .md > p", scope).textContent, thinking, "Complete thinking projection");
				element<HTMLDetailsElement>(".thinking", scope).open = true;
				const projectedTool = card(owned ? `${owned.id}:${toolId}` : toolId);
				equal(element(".args", projectedTool).textContent, JSON.stringify(args, null, 2), "Complete projected tool arguments after explicit inspection");
				if (variant === "toolcall_end") toolStatus(projectedTool, "pending", "Pending");
				const tail = owned ? element(`${owned.rows}[data-entry-id="message:assistant:${id}:continuation:1"]`) : scope;
				if (owned) {
					const toolRow = projectedTool.closest(`${owned.rows}[data-entry-id="tool:${toolId}"]`);
					check(scope.nextElementSibling === toolRow && toolRow?.nextElementSibling === tail, "Nested prose, tool and image did not render in separate consecutive rows");
				}
				equal(element<HTMLImageElement>(".md-img", tail).getAttribute("src"), `data:image/png;base64,${imageData}`, "Complete assistant image");
				check(!scope.textContent?.includes("DO NOT RENDER THIS REDUNDANT DELTA") && !tail.textContent?.includes("DO NOT RENDER THIS REDUNDANT DELTA"), "Delta duplicated the authoritative full snapshot");
				if (variant === "done" || variant === "error") {
					send({ type: "message_end", messageId: id, message: { ...message, stopReason: variant === "error" ? "error" : "stop", ...(variant === "error" ? { errorMessage: "provider failed after partial output" } : {}) } });
					copy(scope, text, "Copy response");
					if (variant === "error") check(element(".msg-error", tail).textContent?.includes("provider failed after partial output"), "Partial output lost its terminal failure diagnostic");
				}
			});
		}
	}

	for (const focused of [true, false]) {
		run(`a growing task thinking summary ${focused ? "keeps keyboard activation" : "does not steal focus"}`, async () => {
			const owned = owner();
			const messageId = "growing-summary";
			const row = `${owned.rows}[data-entry-id="message:assistant:${messageId}"]`;
			const composer = element<VscodeTextarea>(".input");
			const block = { type: "thinking", thinking: "Review the revised plan", summary: true, duration: 1 };
			const initial = assistant("", [block]);
			owned.raw({ type: "message_start", messageId, message: initial });
			const heading = element('.thinking-summary-heading[tabindex="0"]', element(row));
			await updated();
			const target = focused ? heading : composer;
			target.focus();
			equal(document.activeElement, target, "The test starts with its intended focus");
			const second = "Check the omitted validation step.";
			const expanded = { ...initial, content: [{ ...block, thinking: [block.thinking, second].join("\n") }] };
			owned.raw({ type: "message_update", messageId, message: expanded, assistantMessageEvent: { type: "thinking_delta", partial: expanded, contentIndex: 0, delta: second } });
			const summary = element("summary.thinking-summary-heading", element(row));
			equal(document.activeElement, focused ? summary : composer, "Only focus on the prior duration hint should transfer");
			if (focused) {
				await browserStep("Enter");
				const line = element(".thinking-summary-line", element(row));
				check(line.checkVisibility() && line.textContent === second, "Enter on the retained focus reveals the second line");
			}
		});
	}

	run("Copy code keeps keyboard focus and the exact code as prose streams after a fence", async () => {
		const messageId = "closed-fence-copy";
		const code = ["  first();", "\tsecond();  "].join("\n");
		const fence = ["```ts", code, "```"].join("\n");
		const update = (text: string) => {
			const message = assistant(text);
			event({ type: "message_update", messageId, message, assistantMessageEvent: { type: "text_delta", partial: message, contentIndex: 0, delta: text } });
		};
		const control = () => element<VscodeButton>('.msg.assistant .code-actions [title="Copy code"]');
		update(fence);
		await updated();
		control().focus();
		equal(document.activeElement, control(), "The closed fence exposes a focusable code action");
		for (const suffix of ["\n\nFirst streamed paragraph.", "\n\nFirst streamed paragraph. More prose."]) {
			update(fence + suffix);
			await updated();
			equal(document.activeElement, control(), "Appending prose must preserve focus on the code action");
			const before = posted.length;
			await browserStep("Enter");
			checkCopy(before, code);
		}
		update(fence + "\n\nFirst streamed paragraph. More prose. Two");
		update(fence + "\n\nFirst streamed paragraph. More prose. Two quick updates.");
		await updated();
		equal(document.activeElement, control(), "Back-to-back snapshots preserve focus without waiting for the first paint");
		const beforeBurstCopy = posted.length;
		await browserStep("Enter");
		checkCopy(beforeBurstCopy, code);
		const composer = element<VscodeTextarea>(".input");
		update(fence + "\n\nFirst streamed paragraph. More prose. Two quick updates. Another update.");
		composer.focus();
		await updated();
		equal(document.activeElement, composer, "Code focus restoration must not reclaim focus after the reader moves on");
		update(fence + "\n\nFirst streamed paragraph. More prose. Two quick updates. Another update. Final update.");
		await updated();
		equal(document.activeElement, composer, "An unrelated composer focus must stay in the composer");
	});

	run("task thinking summaries keep their headline, disclosure and owner through full snapshots and replay", async () => {
		const owned = owner();
		const messageId = "streamed-task-summary";
		const rowSelector = `${owned.rows}[data-entry-id="message:assistant:${messageId}"]`;
		const headline = "Thinking through <retry> wrappers before the next provider request.";
		const remainder = "Compare the two backoff paths.";
		const finalLine = "Keep the retry budget unchanged.";
		const providerNote = {
			trace: "opaque-looking-but-readable-trace", sample: "<img src=x>",
			thinkingSignature: "unreadable-nested-signature", encrypted_content: "unreadable-nested-encrypted-content",
		};
		const signature = "unreadable-thinking-signature";
		const encryptedContent = "unreadable-encrypted-content";
		const opaqueValues = [signature, encryptedContent, providerNote.thinkingSignature, providerNote.encrypted_content];
		const block = { type: "thinking", thinking: ["", ` **${headline}**`].join("\r\n"), summary: true };
		const initial = assistant("", [block]);
		function checkHeading(row: HTMLElement): void {
			const card = element(".thinking-summary", row);
			const head = element(".thinking-summary-heading", card);
			const prefix = element(".thinking-summary-prefix", head);
			const title = element(".thinking-summary-headline", head);
			check(prefix.checkVisibility() && prefix.textContent === "Thinking · " && title.checkVisibility() && title.textContent === headline && !title.querySelector("retry"), "Show the literal provider headline after one Thinking prefix without rendering provider HTML");
			check(card.textContent?.split(`Thinking · ${headline}`).length === 2 && !card.textContent.includes("Thinking summary"), "The headline must appear once without a standalone title");
			check(head.innerText.includes(`Task: ${owned.id}`) && row.innerText.split(`Task: ${owned.id}`).length === 2, "Only this task owns the thinking summary");
		}
		async function openSummary(row: HTMLElement): Promise<void> {
			const trigger = element("summary.thinking-summary-heading", row);
			const disclosure = trigger.closest("details");
			check(disclosure && !disclosure.open, "Expected one collapsed summary disclosure");
			const opened = Promise.withResolvers<void>();
			disclosure.addEventListener("toggle", () => opened.resolve(), { once: true });
			trigger.click();
			await opened.promise;
			flush();
		}
		owned.raw({ type: "message_start", messageId, message: initial });
		const initialRow = element(rowSelector);
		checkHeading(initialRow);
		const initialHeading = element("div.thinking-summary-heading", initialRow);
		initialHeading.style.maxInlineSize = "20ch";
		const range = document.createRange();
		range.selectNodeContents(element(".thinking-summary-headline", initialHeading));
		check(new Set([...range.getClientRects()].map(rect => rect.top)).size > 1, "The full provider headline must wrap at narrow widths");
		check(!initialRow.querySelector("details, .thinking-summary-line"), "A visual wrap must not create another source line or disclosure");
		initialHeading.style.removeProperty("max-inline-size");
		const updatedBlock = { ...block, thinking: [block.thinking, " \t", remainder, ""].join("\r\n"), duration: 0, providerNote, signature, encryptedContent };
		const updatedMessage = { ...initial, content: [updatedBlock] };
		owned.raw({ type: "message_update", messageId, message: updatedMessage, assistantMessageEvent: { type: "thinking_delta", partial: updatedMessage, contentIndex: 0, delta: "Discard redundant delta" } });
		const liveRow = element(rowSelector);
		checkHeading(liveRow);
		const copySelector = 'vscode-button[title^="Copy"], button[title^="Copy"]';
		check(!liveRow.innerText.includes(remainder) && !liveRow.textContent?.includes(providerNote.trace) && !liveRow.querySelector<HTMLElement>(copySelector)?.checkVisibility(), "The streamed remainder, metadata and its copy control must stay out of the collapsed row");
		const liveHeading = element("summary.thinking-summary-heading", liveRow);
		check(!liveHeading.hasAttribute("title") && !element(".thinking-summary-duration", liveRow).checkVisibility(), "An expandable summary must keep its duration inside the disclosure rather than exposing a heading hint");
		await openSummary(liveRow);
		check(element(".thinking-summary-line", liveRow).checkVisibility() && liveRow.innerText.includes(remainder), "One disclosure must reveal the streamed remainder");
		equal(element(".thinking-summary-fact-value", liveRow).textContent, "0ms", "Zero duration still includes its unit");
		const completedBlock = { ...updatedBlock, duration: 2_673, thinking: [updatedBlock.thinking, finalLine].join("\n") };
		const complete = { type: "message_end", messageId, message: { ...updatedMessage, content: [completedBlock] } };
		owned.raw(complete);
		const completedRow = element(rowSelector);
		checkHeading(completedRow);
		check(completedRow.innerText.includes(finalLine) && completedRow.innerText.split(headline).length === 2, "Finalization updates the open remainder without duplicating the headline");
		equal(element(".thinking-summary-fact-value", completedRow).textContent, "2.673s", "Finalization updates the displayed duration in seconds");

		resetFixture({ conversationId: `${conversationId}-replayed`, subagents: [{ type: "subagent_event", payload: { id: owned.id, event: complete } }] });
		const restoredRow = element(rowSelector);
		checkHeading(restoredRow);
		check(!restoredRow.innerText.includes(remainder) && !restoredRow.innerText.includes(providerNote.trace), "Replayed evidence must start collapsed");
		await openSummary(restoredRow);
		const lines = [...restoredRow.querySelectorAll<HTMLElement>(".thinking-summary-line")];
		check(lines.every(line => line.checkVisibility()), "Replayed text must be visible after only one disclosure");
		equal(lines.map(line => line.textContent).join("\n"), [remainder, finalLine].join("\n"), "Replayed remainder preserves each nonblank line without repeating the headline");
		const metadata = element(".thinking-summary-metadata", restoredRow);
		check(restoredRow.querySelectorAll("summary").length === 1, "Multiline content and metadata share the same disclosure");
		check(metadata.checkVisibility() && metadata.innerText.includes(providerNote.trace) && metadata.innerText.includes(providerNote.sample) && !metadata.querySelector("img"), "Expanded readable metadata must be available as inert text");
		const duration = element(".thinking-summary-duration .thinking-summary-fact-value", metadata);
		check(duration.checkVisibility() && duration.textContent === "2.673s" && opaqueValues.every(value => !restoredRow.textContent?.includes(value)) && !metadata.innerText.includes('"summary"'), "Show the formatted duration; opaque fields and summary provenance are not evidence");
		const copyControl = element(copySelector, metadata);
		check(copyControl.checkVisibility(), "Evidence copy must be available inside the expanded area");
		const beforeCopy = posted.length;
		copyControl.click();
		equal(posted.length, beforeCopy + 1, "Copy sends the evidence once");
		const copied = posted.at(-1);
		check(copied?.type === "copy" && typeof copied.text === "string", "Copy must send the readable provider data");
		const copiedText = copied.text;
		const copiedMetadata = JSON.parse(copiedText) as Data;
		const note = copiedMetadata.providerNote as Data | undefined;
		check(note?.trace === providerNote.trace && note.sample === providerNote.sample && opaqueValues.every(value => !copiedText.includes(value)) && !("summary" in copiedMetadata), "Copied evidence keeps the literal provider note and excludes non-readable fields");

		const search = element<VscodeTextfield>(".find-input");
		for (const [query, expected, target] of [
			[headline, "1/1", ".thinking-summary-headline"],
			[remainder, "1/1", ".thinking-summary-line"],
			["Thinking", "1/1", ".thinking-summary-headline"],
			["Thinking ·", "No matches", undefined],
			[providerNote.trace, "No matches", undefined],
			[signature, "No matches", undefined],
		] as const) {
			window.getSelection()?.removeAllRanges();
			search.value = query;
			document.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
			await settle();
			equal(element(".find-status").textContent, expected, `Find result for ${query}`);
			if (target) {
				const mark = restoredRow.querySelector(`${target} mark.current`);
				check(mark?.checkVisibility() && mark.textContent === query, `Find must highlight the displayed task summary text: ${query}`);
			}
		}
	});

	run("root stream restart replaces a shorter full snapshot and retracts only provisional tools", () => {
		const messageId = `restart-${++sequence}`;
		const call = (suffix: string) => ({ type: "toolCall", id: `${messageId}-${suffix}`, name: "bash", arguments: { command: suffix } });
		const abandoned = call("abandoned");
		const detached = call("standalone-preview");
		const finished = call("executed");
		const text = { type: "text", text: "Same prefix with abandoned output" };
		const message = assistant("", [text, abandoned, finished]);
		event({ type: "message_start", messageId, message });
		const row = [...document.querySelectorAll('.transcript > .msg.assistant')].at(-1)!;
		for (const tool of [abandoned, detached]) {
			event({ type: "tool_stream_update", toolCallId: tool.id, toolName: tool.name, update: { content: [{ type: "text", text: "Abandoned preview" }] } });
			check(card(tool.id).isConnected, "Initial provisional card did not render");
		}
		event({ type: "tool_execution_start", toolCallId: finished.id, toolName: finished.name, args: finished.arguments });
		event({ type: "tool_execution_end", toolCallId: finished.id, toolName: finished.name, result: { content: [{ type: "text", text: "Executed output" }] } });
		const executed = card(finished.id);
		// The first painted frame after a restart can be a later delta, not the native start marker.
		const restarted = { ...message, pilotStreamAttempt: 1, pilotAbandonedToolPreviews: [detached.id], content: [{ ...text, text: "Same prefix" }] };
		event({ type: "message_update", messageId, message: restarted, assistantMessageEvent: { type: "text_delta", delta: "Do not replay this" } });
		equal(element(":scope > .blocks > .md > p", row).textContent, "Same prefix", "Restart did not replace the longer abandoned text");
		for (const tool of [abandoned, detached]) check(!document.querySelector(`[data-tool-call-id="${tool.id}"]`), "Restart did not retract the provisional card");
		equal(card(finished.id), executed, "Restart discarded the executed card");
		equal(element(".tool-output .out", executed).textContent, "Executed output", "Restart erased observed execution output");

		event({ type: "message_update", messageId, message });
		const final = { ...restarted, content: [{ ...text, text: "Same prefix, fresh output" }], stopReason: "stop" };
		event({ type: "message_end", messageId, message: final });
		event({ type: "message_update", messageId, message: { ...restarted, pilotStreamAttempt: 2 } });
		copy(row, "Same prefix, fresh output", "Copy response");
		equal(element(":scope > .blocks > .md > p", row).textContent, "Same prefix, fresh output", "A late update regressed the settled retry");
		equal(card(finished.id), executed, "Finalizing the retry removed its executed tool");
		check(!document.querySelector(`[data-tool-call-id="${abandoned.id}"]`), "A stale attempt recreated an abandoned tool");
	});

	run("elapsed-only child progress leaves inline output and the reading position alone", () => {
		const { id, launch, rows, raw } = owner();
		const progress = (durationMs: number, status = "running") => event({ type: "subagent_progress", payload: { id, progress: { id, status, durationMs } } });
		raw({ type: "message_end", messageId: "child-finding", message: assistant("Keep the finding inline.") });
		progress(2_000);
		const finding = element(rows);
		const duration = element(".tool-duration", launch);
		const transcript = element(".transcript");
		const scrollTop = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")!;
		let scrollWrites = 0;
		Object.defineProperty(transcript, "scrollTop", { configurable: true, get: () => scrollTop.get!.call(transcript), set: (value: number) => {
			scrollWrites++;
			scrollTop.set!.call(transcript, value);
		} });
		try {
			progress(2_200);
			progress(3_000);
			equal(duration.textContent, "3s", "Task duration did not advance");
			equal(scrollWrites, 0, "Time-only progress requested a transcript scroll");
			equal(element(rows), finding, "Time-only progress replaced the existing child row");
			equal(document.querySelectorAll(rows).length, 1, "Time-only progress emitted another row");
		} finally {
			Reflect.deleteProperty(transcript, "scrollTop");
		}
		progress(4_000, "completed");
		progress(6_000);
		equal(duration.textContent, "4s", "Late progress changed the completed duration");
		check(![...document.querySelectorAll(".active-task-name")].some(row => row.textContent === id), "Late progress reopened the completed task");
	});

	run("tool duration stays at the top right and omits milliseconds above two seconds", () => {
		const originalNow = Date.now;
		const startedAt = 1_700_000_000_000;
		let now = startedAt;
		Date.now = () => now;
		try {
			for (const [elapsed, expected] of [[90_061_005, "1d1h1m1s"], [3_601_000, "1h1s"], [2_001, "2s"], [2_000, "2s"], [1_999, "1s999ms"], [46, "46ms"], [0, "0ms"]] as const) {
				const call = { toolCallId: `duration-${elapsed}`, toolName: "unknown_tool" };
				now = startedAt;
				event({ type: "tool_execution_start", ...call, args: {} });
				now += elapsed;
				event({ type: "tool_execution_end", ...call, result: { content: [{ type: "text", text: "Done" }] } });
				const current = card(call.toolCallId);
				current.open = false;
				const summary = element(":scope > summary", current);
				const duration = element(".tool-duration", summary);
				const timingBox = duration.getBoundingClientRect();
				const headerBox = summary.getBoundingClientRect();
				check(headerBox.right - timingBox.right <= 12 && timingBox.top - headerBox.top < 20, "Timing belongs at the header's top-right edge");
				equal(current.parentElement!.querySelectorAll(".tool-duration").length, 1, "Tool has one duration and no duplicate footer");
				equal(duration.textContent, expected, `Elapsed duration for ${elapsed}ms`);
				check(duration.getClientRects().length > 0, "Tool duration is visible while collapsed");
			}
			const read = { toolCallId: "duration-with-action", toolName: "read" };
			now = startedAt;
			event({ type: "tool_execution_start", ...read, args: { path: "/project/src/example.ts" } });
			now += 3_200;
			event({ type: "tool_execution_end", ...read, result: { content: [{ type: "text", text: "example" }] } });
			const readCard = card(read.toolCallId);
			readCard.parentElement!.style.maxWidth = "300px";
			const header = element(":scope > summary", readCard);
			const action = element(".read-action a", header);
			const time = element(".tool-duration", header);
			for (const expanded of [false, true]) {
				readCard.open = expanded;
				const timingBox = time.getBoundingClientRect();
				check(action.getBoundingClientRect().right <= timingBox.left, "File action sits to the left of elapsed time");
				check(header.getBoundingClientRect().right - timingBox.right <= 12, "Read duration stays flush right at narrow width");
				equal(time.textContent, "3s", "Long read reports whole seconds");
			}
			event({ type: "tool_execution_end", toolCallId: "duration-not-observed", toolName: "unknown_tool", result: { content: [] } });
			const untimed = card("duration-not-observed");
			check(!element(".tool-duration", untimed).getClientRects().length, "An unobserved start has no displayed duration");
		} finally {
			Date.now = originalNow;
		}
	});

	for (const nested of [false, true]) {
		for (const type of ["tool_stream_update", "tool_execution_start", "tool_execution_update", "tool_execution_end"]) {
			run(`${nested ? "nested" : "root"} ${type}: original card, complete arguments and mixed output`, () => {
				configureEvidence({ unknown_complete_tool: allEvidence });
				const owned = nested ? owner() : undefined;
				const send = owned?.raw ?? event;
				const id = `tool-${++sequence}`;
				const key = owned ? `${owned.id}:${id}` : id;
				const args = { command: `run ${large}`, nested: { exact: large } };
				const content = [{ type: "text", text: `stdout ${large}` }, image, { type: "text", text: `stderr ${large}` }, { type: "opaque", payload: { exact: large } }];
				if (type !== "tool_stream_update") send({ type: "tool_execution_start", toolCallId: id, toolName: "unknown_complete_tool", args: type === "tool_execution_update" ? { before: true } : args });
				if (type === "tool_stream_update") {
					send({ type, toolCallId: id, toolName: "unknown_complete_tool", update: { content: [{ type: "text", text: `preview ${large}` }] } });
					const previewCard = card(key);
					check(element(".tool-preview", previewCard).textContent?.includes(`preview ${large}`), "Complete provisional content missing");
					toolStatus(previewCard, "partial", "Provisional");
					send({ type: "tool_execution_start", toolCallId: id, toolName: "unknown_complete_tool", args });
					equal(card(key), previewCard, "Execution replaced the provisional card identity");
					toolStatus(previewCard, "running", "Running");
				} else if (type === "tool_execution_start") {
					toolStatus(card(key), "running", "Running");
				} else {
					send({ type, toolCallId: id, toolName: "unknown_complete_tool", args, ...(type === "tool_execution_update" ? { partialResult: { content, details: { diagnostic: large } } } : { result: { content, details: { diagnostic: large } } }) });
					if (type === "tool_execution_update") toolStatus(card(key), "running", "Running");
				}
				const current = card(key);
				equal(element(".args", current).textContent, JSON.stringify(args, null, 2), "Complete tool arguments");
				if (type === "tool_execution_update" || type === "tool_execution_end") {
					const blocks = element(".tool-output", current).children;
					equal(blocks.length, 4, "Mixed content block count/order");
					equal(blocks[0].textContent, `stdout ${large}`, "Complete stdout");
					equal(element<HTMLImageElement>("img", blocks[1]).getAttribute("src"), `data:image/png;base64,${imageData}`, "Complete tool media");
					equal(blocks[2].textContent, `stderr ${large}`, "Complete stderr");
					equal(element("pre", blocks[3]).textContent, JSON.stringify(content[3], null, 2), "Unknown structured block fallback");
					equal(element(".tool-structured pre", current).textContent, JSON.stringify({ diagnostic: large }, null, 2), "Complete structured diagnostics");
					copy(blocks[0], `stdout ${large}`);
				}
				if (owned) check(current.closest(`${owned.rows}[data-entry-id="tool:${id}"]`), "Tool escaped its attributed row");
				if (type === "tool_stream_update") {
					send({ type: "tool_execution_end", toolCallId: id, toolName: "unknown_complete_tool", result: { content: [{ type: "text", text: "committed result" }] } });
					equal(card(key), current, "Final execution replaced provisional card");
					equal(element(".tool-output", current).textContent, "committed result", "Final result did not replace provisional output");
					equal(element<HTMLDetailsElement>(".tool-preview", current).open, false, "Final result did not collapse retained provisional preview");
					check(element(".preview-content", current).textContent?.includes(`preview ${large}`), "Final result discarded complete received preview");
					send({ type: "tool_stream_update", toolCallId: id, toolName: "unknown_complete_tool", update: { content: [{ type: "text", text: "stale preview" }] } });
					equal(element(".tool-output", current).textContent, "committed result", "Stale preview regressed completed output");
				}
			});
		}

		run(`${nested ? "nested" : "root"} tool_execution_update before start: one original card and terminal result reconciliation`, () => {
			const owned = nested ? owner() : undefined;
			const send = owned?.raw ?? event;
			const id = `out-of-order-${++sequence}`;
			const key = owned ? `${owned.id}:${id}` : id;
			send({ type: "tool_execution_update", toolCallId: id, toolName: "unknown_tool", args: { input: large }, partialResult: { content: [{ type: "text", text: large }] } });
			const original = card(key);
			equal(element(".tool-output", original).textContent, large, "Update before start lost complete partial output");
			toolStatus(original, "running", "Running");
			send({ type: "tool_execution_start", toolCallId: id, toolName: "unknown_tool", args: { input: large } });
			equal(card(key), original, "Late start duplicated the tool card");
			send({ type: "tool_execution_end", toolCallId: id, toolName: "unknown_tool", result: { content: [{ type: "text", text: `${large} final` }] } });
			send({ type: "message_end", messageId: `result-${++sequence}`, message: { role: "toolResult", toolCallId: id, toolName: "unknown_tool", content: [{ type: "text", text: `${large} final` }], timestamp: sequence } });
			equal(document.querySelectorAll(`[data-tool-call-id="${key}"]`).length, 1, "Tool-result message duplicated the completed card");
			equal(element(".tool-output", original).textContent, `${large} final`, "Result reconciliation erased final output");
			send({ type: "tool_execution_update", toolCallId: id, toolName: "unknown_tool", partialResult: { content: [{ type: "text", text: "stale" }] } });
			equal(element(".tool-output", original).textContent, `${large} final`, "Late update regressed completed output");
			toolStatus(original, "done", "Completed");
		});

		run(`${nested ? "nested" : "root"} cumulative ANSI tool output: retained node and exact raw copy`, () => {
			const owned = nested ? owner() : undefined;
			const send = owned?.raw ?? event;
			const id = `ansi-${++sequence}`;
			const key = owned ? `${owned.id}:${id}` : id;
			send({ type: "tool_execution_start", toolCallId: id, toolName: "bash", args: { command: "emit ANSI" } });
			send({ type: "tool_execution_update", toolCallId: id, toolName: "bash", partialResult: { content: [{ type: "text", text: "\u001b[31mA\u001b[0m" }] } });
			const output = element(".tool-output .out", card(key));
			equal(output.textContent, "A", "Initial ANSI partial output");
			send({ type: "tool_execution_update", toolCallId: id, toolName: "bash", partialResult: { content: [{ type: "text", text: "\u001b[31mAB\u001b[0m" }] } });
			equal(element(".tool-output .out", card(key)), output, "ANSI partial update replaced output node");
			equal(output.textContent, "AB", "Cumulative ANSI partial appended old bytes");
			const final = "\u001b[?25l\u001b]0;window title\u0007\u001b[38;2;40;160;80mOK\u001b]2;other title\u001b\\\u001b[0m\u001b[?25h";
			send({ type: "tool_execution_end", toolCallId: id, toolName: "bash", result: { content: [{ type: "text", text: final }] } });
			equal(element(".tool-output .out", card(key)), output, "Final ANSI output replaced output node");
			equal(output.textContent, "OK", "Terminal controls must not leak into visible output");
			equal(getComputedStyle(element("span", output)).color, "rgb(40, 160, 80)", "Supported SGR still colors the tool output");
			copy(element(".tool-output", card(key)), final);
		});

		run(`${nested ? "nested" : "root"} late tool failure diagnostics: preserve partial output and terminal error`, () => {
			configureEvidence({ unknown_diagnostic_tool: { showRawResultEvidence: true } });
			const owned = nested ? owner() : undefined;
			const send = owned?.raw ?? event;
			const id = `late-diagnostics-${++sequence}`;
			const key = owned ? `${owned.id}:${id}` : id;
			send({ type: "tool_execution_end", toolCallId: id, toolName: "unknown_diagnostic_tool", isError: true, result: { content: [{ type: "text", text: large }], details: { stderr: "original stderr" } } });
			const current = card(key);
			send({ type: "tool_execution_end", toolCallId: id, toolName: "unknown_diagnostic_tool", result: { details: { finalDiagnostic: large } } });
			send({ type: "tool_execution_end", toolCallId: id, toolName: "unknown_diagnostic_tool", result: { content: [], details: { stderr: "late stderr", finalDiagnostic: large } } });
			equal(element(".tool-output .out", current).textContent, large, "Late diagnostic erased received output");
			toolStatus(current, "error", "Error");
			const details = element(".tool-structured pre", current).textContent ?? "";
			equal(card(key), current, "Late diagnostic replaced original tool card");
			check(details.includes("late stderr") && details.includes(large), "Late structured diagnostics did not enrich original result");
			copy(element(".tool-output", current), large);
		});

		run(`${nested ? "nested" : "root"} duplicate empty tool end: preserve media-only result`, () => {
			configureEvidence({ media_tool: { showRawResultEvidence: true } });
			const owned = nested ? owner() : undefined;
			const send = owned?.raw ?? event;
			const id = `late-media-${++sequence}`;
			const key = owned ? `${owned.id}:${id}` : id;
			send({ type: "tool_execution_end", toolCallId: id, toolName: "media_tool", isError: true, result: { content: [image] } });
			const current = card(key);
			const original = element<HTMLImageElement>(".tool-output img", current);
			send({ type: "tool_execution_end", toolCallId: id, toolName: "media_tool", result: { content: [], details: { stderr: "late image diagnostic" } } });
			equal(element(".tool-output img", current), original, "Empty duplicate completion discarded received media node");
			equal(original.getAttribute("src"), `data:image/png;base64,${imageData}`, "Empty duplicate completion discarded media bytes");
			equal(current.dataset.status, "error", "Empty duplicate completion erased media-tool failure");
			check(element(".tool-structured pre", current).textContent?.includes("late image diagnostic"), "Late media diagnostic lost");
		});

		run(`${nested ? "nested" : "root"} xdev execute: effective identity, arguments and complete inner diagnostics`, () => {
			configureEvidence({ eval: allEvidence });
			const owned = nested ? owner() : undefined;
			const send = owned?.raw ?? event;
			const id = `device-${++sequence}`;
			const key = owned ? `${owned.id}:${id}` : id;
			const args = { code: large };
			send({ type: "tool_execution_start", toolCallId: id, toolName: "write", args: { path: "xd://eval", content: JSON.stringify(args) } });
			send({ type: "tool_execution_end", toolCallId: id, toolName: "write", result: { content: [{ type: "text", text: large }], details: { xdev: { mode: "execute", tool: "eval", args, inner: { stderr: large, status: "complete" } } } } });
			const current = card(key);
			equal(element(".tname", current).textContent, "eval", "Device-dispatch effective tool identity");
			equal(element(".args", current).textContent, JSON.stringify(args, null, 2), "Device-dispatch effective arguments");
			equal(element(".tool-structured pre", current).textContent, JSON.stringify({ stderr: large, status: "complete" }, null, 2), "Device-dispatch inner diagnostics");
			copy(element(".tool-output", current), large);
		});

		for (const effectiveName of ["edit", "ast_edit", "write"] as const) {
			run(`${nested ? "nested" : "root"} xd://${effectiveName}: inner diff never exposes filesystem controls across reconnect`, () => {
				configureEvidence({ [effectiveName]: allEvidence });
				const owned = nested ? owner() : undefined;
				const send = owned?.raw ?? event;
				const id = `device-edit-${++sequence}`;
				const key = owned ? `${owned.id}:${id}` : id;
				const innerArgs = { path: "/workspace/not-a-local-edit.ts", input: "device request", content: "device payload" };
				const transportArgs = { path: `xd://${effectiveName}`, content: JSON.stringify(innerArgs) };
				const inner = { path: innerArgs.path, diff: "-1 old\n+1 new", firstChangedLine: 1, diagnosticsSummary: "device diagnostic" };
				const start = { type: "tool_execution_start", toolCallId: id, toolName: "write", args: transportArgs };
				const end = { type: "tool_execution_end", toolCallId: id, toolName: "write", result: { content: [{ type: "text", text: "Complete device result" }], details: { xdev: { mode: "execute", tool: effectiveName, args: innerArgs, inner } } } };
				send(start);
				send(end);
				const current = card(key);
				function assertDeviceOnly(): void {
					equal(element(".tname", current).textContent, effectiveName, "Effective device identity must remain visible");
					check(!current.querySelector(".file-block, .file-head, .diffview"), "Device inner diff became a filesystem mutation view");
					check(!Array.from(current.querySelectorAll("vscode-button")).some(button => /^(?:Diff|Open|Revert)$/.test(button.textContent?.trim() ?? "")), "Device result exposed filesystem Diff/Open/Revert controls");
					equal(element(".outer-dispatch-arguments pre", current).textContent, JSON.stringify(transportArgs, null, 2), "Original device transport arguments must remain complete");
					equal(element(".tool-structured pre", current).textContent, JSON.stringify(inner, null, 2), "Complete device inner diff must remain inspectable as data");
					copy(element(".tool-output", current), "Complete device result");
				}
				assertDeviceOnly();
				const subagents = owned ? [{ type: "subagent_progress", payload: { id: owned.id, progress: { id: owned.id, status: "running" }, transcript: { entries: [{ id: `tool:${id}`, kind: "tool", toolName: effectiveName, args: innerArgs, transportArgs, result: { content: end.result.content, details: inner }, done: true }] } } }] : [];
				resetFixture({ subagents, runtimeEvents: owned ? [] : [start, end] });
				equal(card(key), current, "Reconnect must preserve the original device card");
				assertDeviceOnly();
			});
		}

		for (const shape of ["text", "object", "image", "failure", "empty"] as const) {
			run(`${nested ? "nested" : "root"} safe generic fallback: ${shape}`, () => {
				const owned = nested ? owner() : undefined;
				const send = owned?.raw ?? event;
				const id = `generic-${++sequence}`;
				const key = owned ? `${owned.id}:${id}` : id;
				const hostile = '<img src="https://invalid.example/secret" onerror="window.executed = true"><script>window.executed = true</script>';
				const payload = shape === "text" || shape === "failure" ? [{ type: "text", text: `${hostile}${large}` }] : shape === "object" ? { arbitrary: hostile, payload: large, renderer: "window.executed = true" } : shape === "image" ? [image, { type: "image", url: "https://invalid.example/private.png" }, { type: "image", mimeType: "image/svg+xml", data: btoa(hostile) }] : undefined;
				send({ type: "tool_execution_end", toolCallId: id, toolName: "unregistered_hostile_renderer", isError: shape === "failure", result: { content: payload } });
				const current = card(key);
				const output = element(".tool-output", current);
				if (shape === "text" || shape === "failure") {
					equal(element("pre", output).textContent, `${hostile}${large}`, "Safe complete unknown-tool text");
					copy(output, `${hostile}${large}`);
				} else if (shape === "object") equal(element("pre", output).textContent, JSON.stringify(payload, null, 2), "Safe complete unknown-tool object");
				else if (shape === "image") {
					equal(element<HTMLImageElement>("img", output).getAttribute("src"), `data:image/png;base64,${imageData}`, "Safe complete unknown-tool image");
					check(element(".md-img-load", output).textContent?.includes("private.png"), "Remote image requires explicit consent");
					check(output.textContent?.includes("Image bytes unavailable or unsupported media type"), "Unsupported media needs an explanation");
				} else check(output.textContent?.includes("no output received"), "Empty output must be explicit");
				if (shape === "failure") equal(current.dataset.status, "error", "Unknown-tool failure must remain failed");
				check(!output.querySelector('script, img[src^="http"], [onerror]'), "Untrusted output became active markup or fetched remote media");
				check(Reflect.get(window, "executed") !== true, "Untrusted renderer code executed");
			});
		}
	}

	for (const terminal of ["tool_execution_end", "toolResult"] as const) {
		run(`root preview without a start: ${terminal} completes the original Read card`, () => {
			const id = `preview-only-${++sequence}`;
			const tool = { toolCallId: id, toolName: "read" };
			const preview = "provisional read output";
			const final = "settled read output";
			const content = [{ type: "text", text: final }];
			event({ type: "tool_stream_update", ...tool, update: { content: [{ type: "text", text: preview }] } });
			const original = card(id);
			toolStatus(original, "partial", "Provisional");
			check(!original.querySelector(":scope > summary .status-pill.warning"), "A provisional preview alone does not prove truncation");
			function completed(): void {
				equal(document.querySelectorAll(`[data-tool-call-id="${id}"]`).length, 1, "Terminal result duplicated the preview card");
				equal(card(id), original, "Terminal result replaced the original preview card");
				toolStatus(original, "done", "Completed");
				equal(element(".tool-output pre", original).textContent, final, "Terminal result did not render as final output");
				equal(element(".tool-preview:not(.hidden) .preview-content pre", original).textContent, preview, "Terminal result discarded the provisional preview");
			}
			if (terminal === "tool_execution_end") {
				event({ type: terminal, ...tool, result: { content } });
				completed();
			}
			event({ type: "message_end", messageId: `result-${++sequence}`, message: { role: "toolResult", ...tool, content, timestamp: sequence } });
			completed();
		});
	}

	run("read, grep, todo and user cards show their standard leading identities", () => {
		const shapes = new Set<string>();
		for (const [name, glyph] of [["read", "book"], ["grep", "search"], ["todo", "edit"], ["unregistered_tool", "tool"]] as const) {
			const id = `identity-${name}`;
			event({ type: "tool_execution_start", toolCallId: id, toolName: name, args: {} });
			const current = card(id);
			toolStatus(current, "running", "Running");
			const leading = element(":scope > summary .card-icon", current);
			equal(leading.dataset.icon, glyph, `${name} uses its identity glyph while busy`);
			const svg = leading.querySelector("svg");
			check(svg && svg.getBBox().width > 0, `${name} has a drawn silhouette`);
			shapes.add(svg.innerHTML);
			event({ type: "tool_execution_end", toolCallId: id, toolName: name, result: { content: [{ type: "text", text: "Result retained" }] } });
			toolStatus(current, "done", "Completed");
		}
		equal(shapes.size, 4, "Read, grep, todo and unknown tools are visually distinguishable");
		event({ type: "message_end", messageId: "person-icon-prompt", message: { role: "user", timestamp: ++sequence, content: "A person's prompt" } });
		const person = element('.msg.user .card-icon[data-icon="person"]');
		equal(person.dataset.tone, "neutral", "A human prompt does not claim a tool lifecycle");
	});

	run("confirmed truncation is visible while collapsed without replacing the accessible or exit status", () => {
		const text = "Retained prefix";
		const meta = { truncation: { direction: "head", truncatedBy: "lines" } };
		for (const [isError, exitCode] of [[false, undefined], [true, undefined], [true, 1]] as const) {
			const tool = { toolCallId: `upstream-partial-${++sequence}`, toolName: "bash" };
			event({ type: "tool_execution_end", ...tool, isError, result: { content: [{ type: "text", text }], details: { meta, ...(exitCode === undefined ? {} : { exitCode }) } } });
			const current = card(tool.toolCallId);
			current.open = false;
			toolStatus(current, isError ? "error" : "warning", isError ? "Error · Truncated" : "Truncated");
			const outcome = element(":scope > summary .tool-outcome", current);
			check(outcome.checkVisibility({ opacityProperty: true, visibilityProperty: true }), "Truncation needs readable text before hover or expansion");
			equal(outcome.textContent, isError && exitCode === undefined ? "Error · Truncated" : "Truncated", "The summary labels truncation and any failure not already conveyed by the exit code");
			equal([...current.querySelectorAll(":scope > summary .status-pill")].map(badge => badge.textContent).join(","), exitCode === undefined ? "" : `exit ${exitCode}`, "The exit code remains a separate status");
			equal(element(".tool-output", current).textContent, text, "Partial status preserves received output");
		}
	});

	run("an otherwise unlabeled error is distinguishable from the same tool succeeding in monochrome", () => {
		for (const isError of [false, true]) {
			const call = { toolCallId: `empty-result-${isError}`, toolName: "unknown_tool" };
			event({ type: "tool_execution_end", ...call, isError, result: { content: [] } });
			const current = card(call.toolCallId);
			current.style.filter = "grayscale(1)";
			const header = element(":scope > summary", current);
			toolStatus(current, isError ? "error" : "done", isError ? "Error" : "Completed");
			equal(element(".card-icon", header).dataset.icon, "tool", "Failure must not replace the tool identity glyph");
			for (const open of [false, true]) {
				current.open = open;
				const outcome = element(".tool-outcome", header);
				equal(outcome.checkVisibility({ opacityProperty: true, visibilityProperty: true }), isError, "Only this unmatched failure needs an explicit text cue");
				if (isError) equal(outcome.textContent, "Error", "The failure cue is readable without relying on color");
			}
		}
	});

	run("recovered interrupted tool warns and retains partial output without claiming success", () => {
		const tool = { toolCallId: `interrupted-${++sequence}`, toolName: "unknown_tool" };
		const text = "Partial output before recovery";
		event({ type: "tool_execution_update", ...tool, replayInterrupted: true, partialResult: { content: [{ type: "text", text }] } });
		const current = card(tool.toolCallId);
		toolStatus(current, "warning", "Interrupted · partial retained");
		equal(element(".tool-output", current).textContent, text, "Interrupted tool lost its partial output");
	});

	run("a turn ending without a final tool result does not complete the preview", () => {
		const tool = { toolCallId: `no-final-result-${++sequence}`, toolName: "unknown_tool" };
		event({ type: "tool_stream_update", ...tool, update: { content: [{ type: "text", text: "Preview without a result" }] } });
		event({ type: "agent_end", messages: [], isTerminal: true });
		toolStatus(card(tool.toolCallId), "warning", "No final result received");
	});

	run("Read ending without a result warns and retains partial output", () => {
		const tool = { toolCallId: `read-missing-result-${++sequence}`, toolName: "read" };
		const text = "Partial read before execution ended";
		event({ type: "tool_execution_start", ...tool, args: { path: "partial.txt" } });
		event({ type: "tool_execution_update", ...tool, partialResult: { content: [{ type: "text", text }] } });
		const original = card(tool.toolCallId);
		equal(element(".tool-output", original).textContent, text, "Partial read did not render before execution ended");
		event({ type: "tool_execution_end", ...tool });
		equal(card(tool.toolCallId), original, "Resultless end replaced the Read card");
		toolStatus(original, "warning", "No final result received");
		equal(element(".tool-output", original).textContent, text, "Resultless end discarded partial output");
	});

	run("shell outcome pills show the actual exit code or a neutral outcome", () => {
		for (const [exitCode, cancelled, label, tone] of [
			[0, false, "Exited · 0", ".success"],
			[7, false, "Exited · 7", ".error"],
			[7, true, "Cancelled", ":not(.success, .error, .warning)"],
			[undefined, false, "Outcome unavailable", ":not(.success, .error, .warning)"],
		] as const) {
			window.dispatchEvent(new MessageEvent("message", { data: { type: "bashResult", command: "demo command", output: "", exitCode, cancelled } }));
			flush();
			const shell = [...document.querySelectorAll('.transcript > .user-bash')].at(-1)!;
			equal(element(`.tool-outcome.status-pill${tone}`, shell).textContent, label, "Shell outcome");
		}
	});

	run("Bash keeps the highlighted invocation above streaming and final output", async () => {
		const call = { toolCallId: "bash-cli", toolName: "bash" };
		const command = "lsp --help";
		event({ ...call, type: "tool_execution_start", args: { command } });
		const tool = card(call.toolCallId);
		const summary = element(":scope > summary", tool);
		const source = element("code", summary);
		tool.style.setProperty("--vscode-symbolIcon-functionForeground", "#b180d7");
		tool.style.setProperty("--vscode-symbolIcon-variableForeground", "#75beff");
		await toggleCard(tool);
		equal(element(".tbody pre code", tool), source, "Opening moves the highlighted preview into the card body");
		const program = element(".hljs-title", source);
		const option = element(".hljs-attr", source);
		equal(program.textContent, "lsp", "External command name is highlighted");
		equal(option.textContent, "--help", "The entire option is highlighted");
		check(getComputedStyle(program).color !== getComputedStyle(option).color, "Program and option use distinct syntax colors");
		event({ ...call, type: "tool_execution_update", partialResult: { content: "partial help" } });
		equal(element(".tbody pre code", tool), source, "Partial output preserves the command");
		event({ ...call, type: "tool_execution_end", result: { content: "full help", details: { exitCode: 0 } } });
		const output = element(".tool-output .out", tool);
		check(source.checkVisibility() && source.getBoundingClientRect().bottom <= output.getBoundingClientRect().top, "The command stays visible above the result");
		equal(source.textContent, command, "Completion preserves the invocation");
		equal(output.textContent, "full help", "Output stays separate from the command");
		copy(tool, command, "Copy command");
		await toggleCard(tool);
		equal(element("code", summary), source, "Collapsing restores the same preview");
	});

	run("expanded Bash cards show the entire command in a narrow Conversation", async () => {
		const viewport = conversation();
		viewport.style.inlineSize = "300px";
		try {
			const lines = [
				`if [[ "$VALUE" == "a&b" ]]; then`,
				`\tprintf '%s\\n' "<$VALUE>" > "$OUTPUT" # keep literal shell text`,
				"fi",
				`printf '%s\\n' '${"x".repeat(300)}'`,
				"",
				"\t  printf 'command tail'  ",
			];
			const command = lines.join("\n");
			const output = "Bash stdout";
			const call = { toolCallId: "complete-bash-command", toolName: "bash" };
			event({ ...call, type: "tool_execution_start", args: { command } });
			event({ ...call, type: "tool_execution_end", result: { content: [{ type: "text", text: output }] } });
			const tool = card(call.toolCallId);
			toolLanguageIcon(tool, "bash", "Bash");
			equal(element(".tsummary", tool).textContent, command, "Bash summary keeps the command without a language label");
			check(!tool.open, "Tool Bash starts collapsed");
			window.dispatchEvent(new MessageEvent("message", { data: { type: "bashResult", command, output, exitCode: 0 } }));
			flush();
			const shell = element<HTMLDetailsElement>(".user-bash", viewport);
			if (shell.open) element(":scope > summary", shell).click();

			for (const [label, bash] of [["Tool Bash", tool], ["User Bash", shell]] as const) {
				const summary = element(":scope > summary", bash);
				const source = element("code", summary);
				const previewHeight = source.getBoundingClientRect().height;
				const lineHeight = Number.parseFloat(getComputedStyle(source).lineHeight);
				check(!bash.open && previewHeight > 0 && Math.abs(previewHeight - lineHeight) <= 1, `${label}: the collapsed command is one visual line`);

				await toggleCard(bash);
				const pane = bash === tool ? element(".tbody .tool-source", bash) : summary;
				check(bash.open && element("code", pane) === source, `${label}: opening the card expands the same command`);
				equal(source.textContent, command, `${label}: the card keeps the entire command verbatim`);
				equal(source.innerText, command, `${label}: the displayed command preserves hard line breaks and whitespace`);
				equal(bash.textContent?.split(command).length, 2, `${label}: the full command is rendered only once`);
				check(source.querySelector(".hljs-keyword")?.textContent === "if", `${label}: Bash keywords are highlighted`);
				check([...source.querySelectorAll(".hljs-string")].some(token => token.textContent?.includes("<$VALUE>")), `${label}: Bash strings keep literal markup characters`);
				check(source.querySelector(".hljs-variable")?.textContent === "$VALUE", `${label}: Bash variables are highlighted`);
				check(source.querySelector(".hljs-comment")?.textContent === "# keep literal shell text", `${label}: Bash comments are highlighted`);
				check(visibleSourceLineCount(source, source, label) > lines.length, `${label}: the long token wraps onto additional lines`);
				const commandBounds = source.getBoundingClientRect();
				const paneBounds = pane.getBoundingClientRect();
				check(commandBounds.right <= paneBounds.right + 1 && commandBounds.bottom <= paneBounds.bottom + 1, `${label}: the expanded card does not clip the command`);
				if (bash === tool) {
					const button = element<VscodeButton>('vscode-button[title="Copy command"]', pane);
					await button.updateComplete;
					const glyph = element("svg", button).getBoundingClientRect();
					check(glyph.width > 0 && glyph.right <= paneBounds.right && glyph.bottom <= paneBounds.bottom, "Command copy icon is not clipped");
					copy(pane, command, "Copy command");
				}
				equal(element(".out", bash).textContent, output, `${label}: stdout is unchanged`);
			}
			check(viewport.scrollWidth <= viewport.clientWidth + 1, "Expanded Bash commands fit without panning Conversation");
		} finally { viewport.style.removeProperty("inline-size"); }
	});

	for (const type of ["message_start", "message_update", "message_end"] as const) {
		run(`nested ${type}: stable role-aware owned message`, () => {
			const owned = owner();
			const message = assistant(large);
			const id = `owned-message-${++sequence}`;
			owned.raw({ type, messageId: id, message, ...(type === "message_update" ? { assistantMessageEvent: { type: "text_delta", delta: "redundant", partial: message, contentIndex: 0 } } : {}) });
			equal(element(`${owned.rows} .blocks > .md > p`).textContent, large, "Complete nested message");
			equal(document.querySelectorAll(owned.rows).length, 1, "Exactly one owned message entry");
		});
	}

	for (const contentKind of ["string", "blocks"] as const) {
		for (const display of [true, false]) {
			run(`nested custom message ${contentKind} display:${display}: ownership and visibility`, () => {
				const owned = owner();
				owned.raw({ type: "message_end", messageId: `custom-${++sequence}`, message: { role: "custom", customType: "owned-notice", timestamp: sequence, display, content: contentKind === "string" ? large : [{ type: "text", text: large }] } });
				const entry = document.querySelector(owned.rows);
				if (display) {
					check(entry, "Visible custom message must mount under its owner");
					equal(element(".note .md > p", entry).textContent, large, "Complete custom message content");
				} else check(!entry, "Hidden custom message must not mount");
			});
		}
	}

	run("nested cache_warming_end error: complete owned stop reason without root notice", () => {
		const owned = owner();
		const rootNotices = document.querySelectorAll(".transcript > .notice").length;
		owned.raw({ type: "cache_warming_start", phase: "idle", provider: "test-provider", model: "test-model" });
		owned.raw({ type: "cache_warming_end", phase: "idle", provider: "test-provider", model: "test-model", outcome: "error", warmingStopReason: large });
		check(element(owned.rows).textContent?.includes(large), "Native cache failure lost complete stop reason");
		equal(document.querySelectorAll(".transcript > .notice").length, rootNotices, "Nested cache failure leaked into root transcript");
	});

	run("nested agent_pause preserves child output and does not change sibling or root status", () => {
		event({ type: "agent_start" });
		const owned = owner();
		const sibling = owner();
		const message = assistant("original child output");
		owned.raw({ type: "agent_start" });
		owned.raw({ type: "message_end", message });
		const original = element(owned.rows);
		const root = element(".footer").textContent;
		const siblingStatus = sibling.launch.dataset.status;
		owned.raw({ type: "agent_pause", messages: [message], yielded: false, awaiting: false });
		owned.raw({ type: "agent_start" });
		owned.raw({ type: "agent_pause", messages: [message], yielded: true, awaiting: false });
		const wait = { type: "agent_pause", messages: [message], yielded: true, awaiting: true };
		owned.raw(wait);
		equal(owned.launch.dataset.status, "running", "A pause ended the child task");
		check(!owned.launch.open && original.checkVisibility(), "A pause opened the launch or hid child output");
		equal(element(owned.rows), original, "A pause replaced the existing message row");
		equal(document.querySelectorAll(owned.rows).length, 1, "A pause duplicated existing output");
		equal(element(".footer").textContent, root, "A pause changed root controls");
		equal(sibling.launch.dataset.status, siblingStatus, "A pause changed another child's status");
		owned.raw({ type: "agent_end", messages: [message] });
		event({ type: "subagent_lifecycle", payload: { id: owned.id, status: "completed" } });
		owned.raw(wait);
		equal(owned.launch.dataset.status, "completed", "A late pause reopened a completed task");
		check(!owned.launch.open && original.checkVisibility(), "A late pause opened the settled launch or hid child output");
		event({ type: "agent_end", messages: [], isTerminal: true, yielded: true });
	});

	const operational: { type: string; payload: Data; text?: string }[] = [
		{ type: "agent_start", payload: {} },
		{ type: "agent_end", payload: { messages: [], isTerminal: false, yielded: true, awaitingAsyncWork: true } },
		{ type: "turn_start", payload: {} },
		{ type: "turn_end", payload: { message: assistant("retained turn"), toolResults: [] } },
		{ type: "auto_compaction_start", payload: { reason: "threshold", action: "context-full" }, text: "threshold" },
		{ type: "auto_compaction_end", payload: { action: "context-full", aborted: false, willRetry: false, errorMessage: `compaction diagnostic ${large}` }, text: `compaction diagnostic ${large}` },
		{ type: "manual_compaction_start", payload: { mode: "custom-mode" }, text: "custom-mode" },
		{ type: "manual_compaction_end", payload: { aborted: true, errorMessage: `manual diagnostic ${large}` }, text: `manual diagnostic ${large}` },
		{ type: "auto_retry_start", payload: { attempt: 2, maxAttempts: 4, delayMs: 3000, errorMessage: `retry diagnostic ${large}` }, text: `retry diagnostic ${large}` },
		{ type: "auto_retry_end", payload: { attempt: 4, success: false, finalError: `exhausted ${large}`, retryErrors: [{ message: "original retry error" }] }, text: `exhausted ${large}` },
		{ type: "cache_warming_start", payload: { phase: "streaming", provider: "test-provider", model: "test-model" } },
		{ type: "cache_warming_end", payload: { phase: "streaming", provider: "test-provider", model: "test-model", outcome: "hit", warmingStopReason: "complete" } },
		{ type: "retry_fallback_applied", payload: { from: "old-model", to: "new-model", role: "advisor", reason: `fallback reason ${large}` }, text: `fallback reason ${large}` },
		{ type: "retry_fallback_succeeded", payload: { model: "new-model", role: "advisor" } },
		{ type: "model_changed", payload: {} },
		{ type: "thinking_level_changed", payload: { thinkingLevel: "high", configured: "auto", resolved: "high" }, text: "high" },
		{ type: "config_warnings_changed", payload: {}, text: "config_warnings_changed" },
		{ type: "goal_updated", payload: { goal: null } },
		{ type: "queue_update", payload: { steering: [large], followUp: ["follow-up"], liveSteered: 1 } },
		{ type: "advisor_cost_changed", payload: {} },
		{ type: "advisor_yielded", payload: {} },
		{ type: "ttsr_triggered", payload: { rules: [{ name: "complete-rule", path: "/rules/full.md", content: `rule content ${large}` }] }, text: `rule content ${large}` },
		{ type: "todo_reminder", payload: { todos: [{ id: "task", content: `todo content ${large}`, status: "in_progress" }], attempt: 2, maxAttempts: 5 }, text: `todo content ${large}` },
		{ type: "todo_auto_clear", payload: {} },
		{ type: "irc_message", payload: { message: { role: "custom", customType: "irc", timestamp: ++sequence, display: true, content: `IRC delivery ${large}` } }, text: `IRC delivery ${large}` },
		{ type: "notice", payload: { level: "error", source: "nested-source", message: `notice diagnostic ${large}` }, text: `notice diagnostic ${large}` },
	];
	for (const fixture of operational) {
		run(`nested ${fixture.type}: ${fixture.text ? "complete owned operational output" : "status isolation without duplicate output"}`, () => {
			const owned = owner();
			owned.raw({ type: "message_end", messageId: `before-${++sequence}`, message: assistant("original owned output") });
			const original = element(owned.rows);
			const rootCount = document.querySelectorAll(".transcript > .note, .transcript > .notice").length;
			const rootFooter = document.querySelector(".footer")?.textContent;
			const priorStatus = owned.launch.dataset.status;
			owned.raw({ type: fixture.type, ...fixture.payload });
			check(original.isConnected && original.textContent?.includes("original owned output"), "Operational event replaced original output");
			equal(document.querySelectorAll(".transcript > .note, .transcript > .notice").length, rootCount, "Nested event leaked to root transcript");
			const rows = Array.from(document.querySelectorAll(owned.rows));
			if (!fixture.text) {
				equal(rows.length, 1, "Internal event duplicated transcript output");
				equal(owned.launch.dataset.status, priorStatus, "Internal event changed task status");
				equal(document.querySelector(".footer")?.textContent, rootFooter, "Nested internal event changed root activity");
			} else {
				check(rows.some(row => row.textContent?.includes(fixture.text!)), "Operational event lost complete owned diagnostic/content");
				if (fixture.type === "notice") check(document.querySelector(`${owned.rows} :is(.error, .notice-error)`), "Notice lost severity");
				if (fixture.type === "thinking_level_changed") {
					equal(rows.length, 2, "Supplied thinking change owns one compact historical record");
					owned.raw({ type: fixture.type, ...fixture.payload });
					equal(document.querySelectorAll(owned.rows).length, 2, "Replayed thinking change must not duplicate history");
				}
			}
		});
	}

	for (const type of ["message_start", "message_end"] as const) {
		run(`root ${type}: complete assistant message on production listener`, () => {
			const id = `root-${++sequence}`;
			event({ type, messageId: id, message: assistant(large) });
			const scope = Array.from(document.querySelectorAll<HTMLElement>(".transcript > .msg.assistant:not(.sa-entry)")).at(-1);
			check(scope, "Root message did not render");
			equal(element(".blocks > .md > p", scope).textContent, large, "Complete root message");
			if (type === "message_end") copy(scope, large, "Copy response");
		});
	}
	for (const type of ["subagent_lifecycle", "subagent_progress", "subagent_event"]) {
		run(`${type}: preserves a closed launch and changes only the original task status`, () => {
			const owned = owner();
			event({ type: "subagent_progress", payload: { progress: { id: owned.id, status: "running", toolCount: 7, currentTool: "bash", currentToolIntent: "building exact output", currentToolArgs: large } } });
			if (type === "subagent_event") owned.raw({ type: "message_end", messageId: `frame-${++sequence}`, message: assistant(large) });
			else event({ type, payload: { id: owned.id, status: "running", progress: { id: owned.id, status: "running", toolCount: 7, currentTool: "bash", currentToolIntent: "building exact output", currentToolArgs: large } } });
			equal(owned.launch.dataset.status, "running", "Frame lost active task status");
			check(!owned.launch.open, "Active frames opened the launch");
			event({ type: "subagent_lifecycle", payload: { id: owned.id, status: "completed" } });
			check(owned.launch.dataset.status === "completed" && !owned.launch.open, "Completion did not update status on the closed launch");
			owned.launch.open = true;
			event({ type: "subagent_progress", payload: { progress: { id: owned.id, status: "completed", toolCount: 7 } } });
			equal(owned.launch.open, true, "Progress closed the manually opened launch");
			equal(document.querySelector(`.transcript > .subagent[data-agent-id="${owned.id}"]`), owned.launch, "Frame replaced the original launch row");
		});
	}
	run("nested goal_updated: scoped complete create/change/clear without root mutation", () => {
		const owned = owner();
		const root = document.querySelector(".footer")?.textContent;
		for (const text of [large, `Changed ${large}`]) {
			const goal = { id: "nested-goal", objective: text, status: "active" };
			owned.raw({ type: "goal_updated", goal });
			equal(element(".sa-goal pre", owned.launch).textContent, JSON.stringify(goal, null, 2), "Complete scoped goal");
			check(!element(".sa-goal", owned.launch).classList.contains("hidden"), "Current nested goal hidden");
		}
		owned.raw({ type: "goal_updated", goal: null });
		check(element(".sa-goal", owned.launch).classList.contains("hidden"), "Cleared scoped goal still displayed");
		equal(document.querySelector(".footer")?.textContent, root, "Nested goal mutated root goal");
	});
	run("nested queue_update: complete scoped queue and liveSteered without root mutation", () => {
		const owned = owner();
		const root = document.querySelector(".queue")?.textContent;
		const queue = { steering: [large, "still queued"], followUp: [`follow ${large}`], liveSteered: 1 };
		owned.raw({ type: "queue_update", ...queue });
		equal(element(".sa-queue pre", owned.launch).textContent, JSON.stringify(queue, null, 2), "Complete scoped queue/liveSteered");
		equal(document.querySelector(".queue")?.textContent, root, "Nested queue mutated root queue");
	});
	run("nested todo_auto_clear: current scoped todos clear while historical reminder remains", () => {
		const owned = owner();
		const root = document.querySelector(".todos")?.textContent;
		const todos = [{ content: large, status: "in_progress" }];
		owned.raw({ type: "todo_reminder", todos, attempt: 2, maxAttempts: 4 });
		equal(element(".sa-todos pre", owned.launch).textContent, JSON.stringify(todos, null, 2), "Complete scoped todo plan");
		const reminder = element(owned.rows);
		owned.raw({ type: "todo_auto_clear" });
		check(element(".sa-todos", owned.launch).classList.contains("hidden"), "Cleared current plan still displayed");
		check(reminder.isConnected && reminder.textContent?.includes(large), "Plan clear erased historical reminder");
		equal(document.querySelector(".todos")?.textContent, root, "Nested todo clear mutated root plan");
	});
	for (const type of invalidNestedTypes) {
		run(`invalid nested ${type}: isolated from root controls, composer and owned output`, () => {
			const owned = owner();
			owned.raw({ type: "message_end", messageId: `isolation-${++sequence}`, message: assistant("owned isolation output") });
			const composer = element<VscodeTextarea>("vscode-textarea.input");
			composer.value = "unsent local draft";
			composer.dispatchEvent(new Event("input", { bubbles: true }));
			const original = element(owned.rows);
			const before = original.innerHTML;
			const footer = document.querySelector(".footer")?.textContent;
			const dialogs = document.querySelectorAll(".dialog").length;
			const posts = posted.length;
			owned.raw({ type, id: "invalid-request", method: "set_editor_text", text: "MUST NOT OVERWRITE DRAFT", phase: "speaking", role: "assistant", turn: 1, input: 1, record: { id: "foreign-question", answer: "foreign answer" }, payload: { id: "foreign-agent", status: "started", event: { type: "notice", message: "foreign note" } }, toolCallId: "foreign-call", toolName: "bash", uri: "file:///private", command: "private", args: { command: "private" }, error: "foreign error" });
			check(element(owned.rows) === original && original.innerHTML === before && document.querySelectorAll(owned.rows).length === 1, "Invalid nested frame mutated owned transcript");
			equal(composer.value, "unsent local draft", "Invalid nested frame mutated draft");
			equal(document.querySelector(".footer")?.textContent, footer, "Invalid nested frame mutated root status");
			equal(document.querySelectorAll(".dialog").length, dialogs, "Invalid nested frame opened root UI");
			equal(posted.length, posts, "Invalid nested frame caused host side effect");
			check(!document.querySelector('[data-agent-id="foreign-agent"]'), "Invalid nested frame created a foreign agent");
		});
	}

	run("nested failed agent: late output and structured diagnostics enrich the original flat tool row", () => {
		configureEvidence({ late_tool: { showRawResultEvidence: true } });
		const owned = owner();
		const id = `late-tool-${++sequence}`;
		owned.raw({ type: "tool_execution_start", toolCallId: id, toolName: "late_tool", args: {} });
		owned.raw({ type: "tool_execution_end", toolCallId: id, toolName: "late_tool", isError: true, result: { content: [{ type: "text", text: "useful partial output" }], details: { stderr: "original stderr" } } });
		event({ type: "subagent_lifecycle", payload: { id: owned.id, status: "failed", error: "agent failure" } });
		equal(owned.launch.open, false, "Terminal failure should leave the launch closed");
		const current = card(`${owned.id}:${id}`);
		owned.raw({ type: "tool_execution_end", toolCallId: id, toolName: "late_tool", result: { details: { lateDiagnostic: large } } });
		equal(card(`${owned.id}:${id}`), current, "Late diagnostic moved the original tool");
		check(element(".tool-output", current).textContent?.includes("useful partial output"), "Late diagnostic erased useful partial output");
		const diagnostics = element(".tool-structured pre", current).textContent ?? "";
		check(diagnostics.includes("original stderr") && diagnostics.includes(large), "Late diagnostics did not merge completely");
		equal(current.dataset.status, "error", "Late success-shaped diagnostic erased tool failure");
		equal(owned.launch.open, false, "Late diagnostic reopened failed launch");
		owned.launch.open = true;
		event({ type: "subagent_progress", payload: { progress: { id: owned.id, status: "completed", toolCount: 1 } } });
		equal(owned.launch.open, true, "Late progress closed the manually opened launch");
		equal(element(':scope > summary .card-icon[data-tone="error"]', owned.launch).title, "Failed", "Late progress changed failed agent into success");
	});

	run("presentation hierarchy, lazy evidence, exact copy and late diagnostic promotion", async () => {
		configureEvidence({ bash: allEvidence });
		const id = `presentation-${++sequence}`;
		event({ type: "message_end", messageId: id, message: { role: "assistant", phase: "commentary", content: [{ type: "text", text: "Quiet explicit commentary" }] } });
		const commentary = element(".assistant-commentary");
		equal(commentary.getAttribute("aria-label"), "Assistant commentary", "Explicit commentary accessibility");
		event({ type: "message_end", messageId: `${id}-final`, message: { role: "assistant", channel: "final", content: [{ type: "text", text: "Primary final answer" }] } });
		check(element(".assistant-final").textContent?.includes("Primary final answer"), "Explicit final answer hierarchy missing");
		const tid = `${id}-tool`;
		event({ type: "tool_execution_start", toolCallId: tid, toolName: "bash", args: { command: "exit 1", note: "lazy-only-search-needle" } });
		event({ type: "tool_execution_end", toolCallId: tid, toolName: "bash", isError: true, result: { content: [{ type: "text", text: "Useful failure output" }], details: { exitCode: 1, stderr: "Command failed" } } });
		const tool = card(tid);
		const args = element<HTMLDetailsElement>(".tool-input", tool);
		const evidence = element<HTMLDetailsElement>(".tool-structured", tool);
		check(!args.open && !args.querySelector("pre")?.textContent && !evidence.open && !evidence.querySelector("pre")?.textContent, "Raw evidence eagerly materialized or initially opened");
		check(!!(element(".tool-output", tool).compareDocumentPosition(args) & Node.DOCUMENT_POSITION_FOLLOWING), "Arguments precede useful output");
		toolStatus(tool, "error", "Error");
		equal(element(".tbadges .status-pill.error", tool).textContent, "exit 1", "Exit status is distinct from the invocation outcome");
		window.dispatchEvent(new MessageEvent("message", { data: { type: "notice", text: "Intervening transcript activity", level: "info" } }));
		flush();
		const notice = element(".transcript .notice");
		check(tool.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING, "New transcript activity should start after the tool");
		tool.open = false;
		event({ type: "tool_execution_end", toolCallId: tid, toolName: "bash", result: { details: { lateDiagnostic: "late complete diagnostic" } } });
		check(card(tid) === tool && !tool.open && !args.open && !evidence.open, "Late diagnostics replace/reopen disclosures");
		check(notice.compareDocumentPosition(tool) & Node.DOCUMENT_POSITION_FOLLOWING, "Accepted live diagnostics must promote the existing standalone tool");
		copy(element(".tool-output", tool), "Useful failure output");
		evidence.open = true; evidence.dispatchEvent(new Event("toggle"));
		check(evidence.textContent?.includes("late complete diagnostic"), "Late raw diagnostics unavailable on demand");
		const search = element<VscodeTextfield>(".find-input");
		window.getSelection()?.removeAllRanges();
		search.value = "lazy-only-search-needle";
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
		await settle();
		check(!document.querySelector("mark.current"), "Raw arguments must not be searchable");
		document.querySelector<HTMLElement>('.find-bar [aria-label="Close find"]')?.click();
		search.value = "";
	});
	run("open Find excludes raw evidence even when it can be inspected", async () => {
		const needle = "raw result visible only while opted in";
		configureEvidence();
		event({ type: "message_end", messageId: `result-${++sequence}`, message: { role: "toolResult", toolCallId: "find-opt-in", toolName: "bash", content: "Normal output", details: { diagnostic: needle }, timestamp: sequence } });
		const tool = card("find-opt-in");
		const search = element<VscodeTextfield>(".find-input");
		window.getSelection()?.removeAllRanges();
		search.value = needle;
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
		await settle();
		equal(element(".find-status").textContent, "No matches", "Disabled raw evidence is not searchable");
		configureEvidence({ bash: { showRawResultEvidence: true } });
		await settle();
		equal(element(".find-status").textContent, "No matches", "Enabled raw evidence is not searchable");
		const evidence = element<HTMLDetailsElement>(".tool-structured", tool);
		check(!tool.open && !evidence.open, "Searching must not expand the card or evidence");
		tool.open = evidence.open = true;
		evidence.dispatchEvent(new Event("toggle"));
		element<VscodeButton>('.find-bar vscode-button[aria-label="Next match"]').click();
		await settle();
		check(evidence.textContent?.includes(needle) && !evidence.querySelector("mark"), "Open raw evidence remains inspectable but unmarked");
		element<VscodeButton>('.find-bar vscode-button[aria-label="Close find"]').click();
		search.value = "";
		configureEvidence();
	});
	run("eval canonical view renders once while distinct aggregate survives", () => {
		const code = ["if True:", "    print(1)"].join("\n");
		const details = { cells: [{ index: 0, code, language: "py", status: "complete", output: "**cell result**", views: [{ text: "**cell result**", view: { kind: "markdown", text: "**cell result**" } }] }] };
		for (const [suffix, aggregate] of [["equivalent", "**cell result**"], ["distinct", "Distinct diagnostic aggregate"]]) {
			const id = `eval-presentation-${suffix}`;
			event({ type: "tool_execution_end", toolCallId: id, toolName: "eval", result: { content: [{ type: "text", text: aggregate }], details } });
			const tool = card(id);
			tool.open = true;
			const source = element(".eval-source code", tool);
			equal(source.textContent, code, "Result-only eval source lost its indentation");
			equal(element(".hljs-keyword", source).textContent, "if", "Result-only Python source is not highlighted");
			copy(tool, code, "Copy code");
			check(element(".tool-eval-output strong", tool).textContent === "cell result", "Known eval view not formatted");
			equal(element(".tool-output", tool).classList.contains("hidden"), suffix === "equivalent", "Distinct aggregate was deduplicated");
			copy(tool, "**cell result**", "Copy raw cell output");
		}
	});
	run("eval cards label argument-only cells with fallback indices", () => {
		const id = "eval-argument-cell-indices";
		const codes = ["print('first argument')", "print('second argument')"];
		event({ type: "tool_execution_start", toolCallId: id, toolName: "eval", args: { language: "py", cells: codes.map(code => ({ code })) } });
		const tool = card(id);
		tool.open = true;
		const sources = tool.querySelectorAll(".eval-source");
		equal(sources.length, codes.length, "Each argument cell has a source");
		for (const [index, code] of codes.entries()) {
			const source = sources[index];
			equal(element(".code-head > span", source).textContent, `Cell ${index} code · py`, "Argument source uses its zero-based position");
			equal(element("code", source).textContent, code, `Argument source for cell ${index}`);
		}
	});
	run("eval cards preserve reported result-only indices", () => {
		const id = "eval-reported-cell-indices";
		const cells = [
			{ index: 3, code: "print('third output')", output: "third output", language: "py", status: "complete" },
			{ index: 8, code: "print('eighth output')", output: "eighth output", language: "py", status: "complete" },
		];
		event({ type: "tool_execution_end", toolCallId: id, toolName: "eval", result: { details: { cells } } });
		const tool = card(id);
		tool.open = true;
		const sources = tool.querySelectorAll(".eval-source");
		const outputs = tool.querySelectorAll(".eval-cell");
		equal(sources.length, cells.length, "Each result cell has a source");
		equal(outputs.length, cells.length, "Each result cell has an output");
		for (const [position, { index, code, output }] of cells.entries()) {
			equal(element(".code-head > span", sources[position]).textContent, `Cell ${index} code · py`, "Result source keeps its reported index");
			equal(element("code", sources[position]).textContent, code, `Reported source for cell ${index}`);
			equal(element(".dim.small", outputs[position]).textContent, `Cell ${index} · Completed`, "Output label keeps its reported index");
			equal(element("pre.out", outputs[position]).textContent, output, `Reported output for cell ${index}`);
		}
	});
	const longEvalLines = ["if True:", ...Array.from({ length: 60 }, (_, index) => `    print(${index})`), `    # ${"x".repeat(300)}`, "    print('last')"];
	const longEvalCode = longEvalLines.join("\n");
	function checkLongEvalSource(source: HTMLElement): void {
		const pane = element("pre", source);
		const code = element("code", pane);
		equal(code.textContent, longEvalCode, "The expanded eval source is complete");
		check(visibleSourceLineCount(code, pane, "Eval") > longEvalLines.length, "The expanded eval source preserves every line and wraps the long token");
	}
	run("eval language icons survive live, nested, and restored tool cards", () => {
		const task = owner();
		const intent = "Compute the result";
		for (const [language, label, code, owned] of [["js", "JavaScript", "console.log(1)", undefined], ["py", "Python", "print(1)", task]] as const) {
			const call = { toolCallId: `language-icon-${language}`, toolName: "eval" };
			const send = owned?.raw ?? event;
			const key = owned ? `${owned.id}:${call.toolCallId}` : call.toolCallId;
			const content = [{ type: "text", text: "1" }];
			for (const frame of [
				{ ...call, type: "tool_execution_start", args: { language, code }, intent },
				{ ...call, type: "tool_execution_update", partialResult: { content } },
				{ ...call, type: "tool_execution_end", result: { content, details: { cells: [{ index: 0, language, code, output: "1", status: "complete" }] } } },
			]) {
				send(frame);
				const current = card(key);
				toolLanguageIcon(current, "eval", label);
				const summary = element(".tsummary", current).textContent ?? "";
				check(!summary.includes(language), `${label}: summary does not repeat the raw language`);
				if (!owned) check(summary.includes(intent), "Eval summary keeps the tool intent");
			}
		}

		const unknown = { toolCallId: "language-icon-unknown", toolName: "eval" };
		event({ ...unknown, type: "tool_execution_start", args: { language: "unknown-lang", code: "sample" } });
		const fallback = card(unknown.toolCallId);
		check(!element(".tname", fallback).querySelector('[role="img"]'), "Unsupported language does not get an icon");
		equal(element(".tsummary", fallback).textContent, "unknown-lang", "Unsupported language keeps its original summary text");

		const restored = { toolCallId: "language-icon-restored", toolName: "eval" };
		resetFixture({ conversationId: `${conversationId}-restored`, messages: [{
			...restored, role: "toolResult", timestamp: ++sequence, content: [{ type: "text", text: "2" }],
			details: { cells: [{ index: 0, language: "js", code: "console.log(2)", output: "2", status: "complete" }] },
		}] });
		toolLanguageIcon(card(restored.toolCallId), "eval", "JavaScript");
	});

	for (const [language, lines] of [
		["bash", ["if true; then", "\tprintf '%s\\n' '<&>'", "fi"]],
		["py", ["if True:", "\tprint('<&>')"]],
		["js", ["if (true) {", "\tconsole.log('<&>');", "}"]],
	] as const) {
		for (const [variant, code] of [
			["CRLF", lines.join("\r\n")],
			["NUL", lines.join("\n").replace("<&>", "<\0&>")],
		] as const) {
			run(`${language} cards display and copy verbatim ${variant} source`, async () => {
				const isBash = language === "bash";
				const call = { toolCallId: `verbatim-source-${language}-${variant}`, toolName: isBash ? "bash" : "eval" };
				const title = isBash ? "Copy command" : "Copy code";
				event({ ...call, type: "tool_execution_start", args: isBash ? { command: code } : { code, language } });
				const tool = card(call.toolCallId);
				await toggleCard(tool);
				const source = element(".tbody pre code", tool);
				equal(source.textContent, code, "Running source is displayed verbatim");
				if (variant === "CRLF") {
					equal(source.querySelector(".hljs-keyword")?.textContent, "if", "CRLF source retains syntax highlighting");
				}
				copy(tool, code, title);

				const details = isBash ? { exitCode: 0 } : { cells: [{ index: 0, code, language, status: "complete", output: "done" }] };
				event({ ...call, type: "tool_execution_end", result: { content: [{ type: "text", text: "done" }], details } });
				const completed = card(call.toolCallId);
				equal(element(".tbody pre code", completed).textContent, code, "Completed source is displayed verbatim");
				copy(completed, code, title);
			});
		}
	}

	run("live eval completion preserves full source, selection, and copy focus", async () => {
		const id = "eval-live-source-interaction";
		const code = longEvalCode;
		event({ type: "tool_execution_start", toolCallId: id, toolName: "eval", args: { code, language: "py" } });
		const tool = card(id);
		tool.open = true;
		toolStatus(tool, "running", "Running");
		const source = element(".eval-source", tool);
		const keyword = element(".hljs-keyword", source);
		equal(keyword.textContent, "if", "Running eval has highlighted source");
		const buttonSelector = 'vscode-button[title="Copy code"]';
		const button = element<VscodeButton>(buttonSelector, source);
		await button.updateComplete;
		button.focus();
		const selection = window.getSelection();
		check(selection, "Chromium exposes document selection");
		const range = document.createRange();
		range.selectNodeContents(keyword);
		selection.removeAllRanges();
		selection.addRange(range);
		equal(document.activeElement, button, "Copy code is focused before completion");
		equal(selection.toString(), "if", "Highlighted source is selected before completion");
		checkLongEvalSource(source);

		const notice = "Evaluation finished with new metadata";
		const output = "Finished printing";
		const cells = [{ index: 0, code, language: "py", status: "complete", exitCode: 0, output }];
		event({ type: "tool_execution_end", toolCallId: id, toolName: "eval", result: { content: [{ type: "text", text: output }], details: { notice, cells } } });
		await updated();
		const completed = card(id);
		toolStatus(completed, "done", "Completed");
		check(element(".tool-presentation", completed).textContent?.includes(notice), "Completion renders new eval metadata");
		const completedSource = element(".eval-source", completed);
		equal(completedSource, source, "Completion retains the original source DOM");
		equal(selection.toString(), "if", "Completion preserves selected source text");
		check(completedSource.contains(selection.anchorNode) && completedSource.contains(selection.focusNode), "Selection remains in the displayed source");
		equal(document.activeElement, button, "Completion preserves Copy code focus");
		checkLongEvalSource(completedSource);
		copy(completedSource, code, "Copy code");
	});
	run("eval cards refresh changed result-only source", () => {
		for (const [language, print] of [["py", "print"], ["js", "console.log"]] as const) {
			const id = `eval-changed-result-source-${language}`;
			const update = (code: string) => {
				const cell = { index: 3, code, language, status: "complete", output: "1" };
				event({ type: "tool_execution_end", toolCallId: id, toolName: "eval", result: { details: { cells: [cell] } } });
			};
			const initialCode = `${print}(1)`;
			update(initialCode);
			const tool = card(id);
			tool.open = true;
			equal(element(".eval-source code", tool).textContent, initialCode, `${language}: initial result-only source is rendered`);

			const changedCode = [`${print}(1 + 0)`, `${print}('<&>')`].join("\r\n");
			for (const [variant, code] of [["CRLF", changedCode], ["NUL", changedCode.replace("<&>", "<\0&>")]] as const) {
				update(code);
				const source = element(".eval-source", card(id));
				const displayed = element("code", source);
				equal(displayed.textContent, code, `${language}: refreshed ${variant} source is displayed verbatim`);
				if (variant === "CRLF") {
					equal(displayed.querySelector(".hljs-string")?.textContent, "'<&>'", `${language}: refreshed source retains syntax highlighting`);
				}
				copy(source, code, "Copy code");
			}
		}
	});
	run("changing the first eval source preserves interaction with the second cell", async () => {
		const id = "eval-first-source-refresh";
		const cells = [
			{ index: 3, code: "print(1)", language: "py", status: "complete", output: "1" },
			{ index: 8, code: longEvalCode, language: "py", status: "complete", output: "second" },
		];
		event({ type: "tool_execution_end", toolCallId: id, toolName: "eval", result: { details: { cells } } });
		const tool = card(id);
		tool.open = true;
		const second = tool.querySelectorAll<HTMLElement>(".eval-source")[1];
		const keyword = element(".hljs-keyword", second);
		const button = element<VscodeButton>('vscode-button[title="Copy code"]', second);
		await button.updateComplete;
		button.focus();
		const selection = window.getSelection();
		check(selection, "Chromium exposes document selection");
		const range = document.createRange();
		range.selectNodeContents(keyword);
		selection.removeAllRanges();
		selection.addRange(range);
		checkLongEvalSource(second);

		const changedFirst = { ...cells[0], code: "print(2)" };
		event({ type: "tool_execution_end", toolCallId: id, toolName: "eval", result: { details: { cells: [changedFirst, cells[1]] } } });
		await updated();
		const sources = card(id).querySelectorAll<HTMLElement>(".eval-source");
		equal(element("code", sources[0]).textContent, changedFirst.code, "Updated first source is rendered");
		equal(sources[1], second, "Unchanged second source DOM is retained");
		equal(document.activeElement, button, "Changing the first source preserves second-cell copy focus");
		equal(selection.toString(), "if", "Changing the first source preserves second-cell selection");
		check(second.contains(selection.anchorNode) && second.contains(selection.focusNode), "Selection remains in the unchanged second source");
		checkLongEvalSource(second);
		const emptyFirst = { ...changedFirst, code: "" };
		event({ type: "tool_execution_end", toolCallId: id, toolName: "eval", result: { details: { cells: [emptyFirst, cells[1]] } } });
		await updated();
		const remainingSources = card(id).querySelectorAll<HTMLElement>(".eval-source");
		equal(remainingSources.length, 1, "Empty first source is removed");
		equal(remainingSources[0], second, "Removing the first source does not detach the second");
		equal(document.activeElement, button, "Removing the first source preserves second-cell copy focus");
		equal(selection.toString(), "if", "Removing the first source preserves second-cell selection");
		checkLongEvalSource(second);
	});

	run("identical structured running waits compact without losing original calls", () => {
		const details = { op: "wait", jobs: [{ id: "job-presentation", type: "bash", status: "running", durationMs: 3_661_234 }] };
		for (const id of ["wait-presentation-one", "wait-presentation-two"]) event({ type: "tool_execution_end", toolCallId: id, toolName: "wait", result: { content: [{ type: "text", text: "Still running" }], details } });
		const second = card("wait-presentation-two");
		check(element(".wait-state", second).textContent === "Running · 1h1m1s", "Wait job duration uses the shared elapsed format");
		check(element(".wait-summary", second).textContent === "Wait ended · 1 job still running", "Wait settlement was confused with job settlement");
		check(second.closest(".wait-repeat"), "Identical adjacent structured wait not compacted");
		copy(element(".tool-output", second), "Still running");
		event({ type: "tool_execution_end", toolCallId: "wait-presentation-three", toolName: "wait", result: { content: [{ type: "text", text: "New diagnostic" }], details: { ...details, interrupted: true } } });
		check(!card("wait-presentation-three").closest(".wait-repeat"), "Diagnostic wait incorrectly grouped");
		check(element(".wait-summary", card("wait-presentation-three")).textContent === "Interrupted", "Wait interruption not visible collapsed");
		event({ type: "tool_execution_end", toolCallId: "wait-presentation-two", toolName: "wait", result: { details: { lateDiagnostic: "Late wait diagnostic" } } });
		check(!second.closest(".wait-repeat"), "Late diagnostics remain labeled unchanged");
		check(card("wait-presentation-two") === second, "Late wait diagnostic replaced stable call");
	});
	run("live wait uses the job snapshot without an empty copy strip", () => {
		const call = { toolCallId: "live-wait-presentation", toolName: "wait" };
		const details = { op: "wait", jobs: [{ id: "bg_13", type: "bash", status: "running", label: "make test-long >local://test.log 2>&1", durationMs: 68_000 }] };
		event({ ...call, type: "tool_execution_start", args: {} });
		event({ ...call, type: "tool_execution_update", partialResult: { content: [{ type: "text", text: "" }], details } });
		const wait = card(call.toolCallId);
		equal(element(".wait-summary", wait).textContent, "Waiting on 1 job", "Collapsed wait lacks live job count");
		equal(element(".wait-state", wait).textContent, "Running · 1m8s", "Wait and job clocks were conflated");
		check(!wait.querySelector(".tool-output pre, .tool-output vscode-button"), "Empty partial content produced an output strip");
		event({ ...call, type: "tool_execution_end", result: { content: [{ type: "text", text: "Wait limit reached" }], details } });
		equal(element(".wait-summary", wait).textContent, "Wait ended · 1 job still running", "Wait completion dropped the live job state");
		copy(element(".tool-output", wait), "Wait limit reached");
	});
	run("deep explicit ancestry retains full width, own IDs and stable placement", () => {
		let previous: HTMLElement | undefined;
		for (let depth = 0; depth < 7; depth++) {
			const id = `DeepPresentation${depth}`;
			event({ type: "subagent_lifecycle", payload: { id, status: "started", parentAgentId: depth ? `DeepPresentation${depth - 1}` : undefined, description: `Depth ${depth}` } });
			const agent = element<HTMLDetailsElement>(`[data-agent-id="${id}"]`);
			check(element(".task-name-pill", agent).textContent === `Task: ${id}`, "Task pill contains ancestry");
			if (previous) {
				check(element(".sa-ancestry", agent).textContent?.includes(`Parent agent: DeepPresentation${depth - 1}`), "Explicit parent not retained");
				check(agent.clientWidth >= previous.clientWidth - 8, "Deep relationships progressively crush content width");
			}
			const parent = agent.parentElement;
			event({ type: "subagent_progress", payload: { id, progress: { id, status: "running", toolCount: 1 } } });
			check(agent === element(`[data-agent-id="${id}"]`) && agent.parentElement === parent, "Progress moved stable owner placement");
			previous = agent;
		}
	});
	run("many tool updates do not serialize closed payload evidence", () => {
		configureEvidence({ bash: allEvidence });
		const stringify = JSON.stringify;
		let serializations = 0;
		JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => { serializations++; return Reflect.apply(stringify, JSON, args); }) as typeof JSON.stringify;
		try {
			const id = "serialization-presentation";
			const args = { command: "stream large output", retained: large };
			event({ type: "tool_execution_start", toolCallId: id, toolName: "bash", args });
			for (let index = 0; index < 40; index++) event({ type: "tool_execution_update", toolCallId: id, toolName: "bash", partialResult: { content: [{ type: "text", text: `${large}\nupdate ${index}` }], details: { diagnostic: large, index } } });
			const tool = card(id);
			check(!tool.querySelector(".tool-input pre")?.textContent && !tool.querySelector(".tool-structured pre")?.textContent, "Closed evidence was serialized into DOM");
			equal(serializations, 0, "Streaming serialized full payloads");
			const argumentsDisclosure = element<HTMLDetailsElement>(".tool-input", tool);
			argumentsDisclosure.open = true; argumentsDisclosure.dispatchEvent(new Event("toggle"));
			check(argumentsDisclosure.textContent?.includes(large), "Complete lazy arguments unavailable");
			equal(serializations, 1, "Arguments should serialize once on explicit inspection");
		} finally { JSON.stringify = stringify; }
	});
	run("upstream partial and transformed output exposes source facts without fetching", () => {
		const id = "availability-presentation";
		const source = "https://invalid.test/never-fetch-availability";
		const meta = { truncation: { direction: "head", truncatedBy: "lines", totalLines: 100, outputLines: 10, totalBytes: 2000, outputBytes: 200, artifactId: "artifact://partial", artifactElidedBytes: 50 }, source: { type: "url", value: source }, pagedSource: true, artifactError: "write" };
		event({ type: "tool_execution_end", toolCallId: id, toolName: "read", result: { content: [{ type: "text", text: "Complete received page" }], details: { meta } } });
		const tool = card(id);
		const notice = element(".tool-availability", tool);
		check(notice.textContent?.includes("10 of 100 lines") && notice.textContent.includes(source) && notice.textContent.includes("partial capture") && notice.textContent.includes("capture unavailable"), "Upstream availability facts missing");
		toolStatus(tool, "warning", "Partial upstream output · Truncated");
		check(!tool.querySelector(":scope > summary .status-pill"), "Partial read does not have a separate truncation badge");
		check(!notice.querySelector("img, iframe, video, audio"), "Source availability caused resource loading");
		copy(element(".tool-output", tool), "Complete received page");
		const raw = element<HTMLDetailsElement>(".tool-structured", tool);
		check(raw.classList.contains("hidden"), "Raw read evidence should be opt-in");
		configureEvidence(undefined, { showRawResultEvidence: true, showOriginalOutput: false, showCompleteArguments: false });
		try {
			raw.open = true;
			raw.dispatchEvent(new Event("toggle"));
			equal(element("pre", raw).textContent, JSON.stringify({ meta }, null, 2), "Original source metadata not retained");
		} finally { configureEvidence(); }
		event({ type: "tool_execution_end", toolCallId: "transformed-presentation", toolName: "bash", result: { content: "Transformed received text", details: { meta: { minimized: { filter: "git", inputBytes: 1000, outputBytes: 20, artifactId: "artifact://raw" } } } } });
		check(element(".tool-availability", card("transformed-presentation")).textContent?.includes("Raw capture: artifact://raw"), "Transformed source recovery unavailable");
	});
	run("unknown text fields and object blocks stay lazy, excluded from Find and exactly copyable", async () => {
		const id = "unknown-evidence-presentation";
		const text = { type: "text", text: "ordinary output", vendorFact: "unique-text-evidence", signature: "opaque-signature" };
		event({ type: "tool_execution_end", toolCallId: id, toolName: "future", result: { content: [text] } });
		const block = element(".tool-output > .content-block", card(id));
		const evidence = element<HTMLDetailsElement>(".block-evidence", block);
		check(!evidence.open && !evidence.querySelector("pre")?.textContent, "Unknown text evidence eagerly rendered");
		event({ type: "message_end", messageId: "unknown-object-presentation", message: { role: "assistant", content: { type: "future", payload: "unique-object-evidence" } } });
		const search = element<VscodeTextfield>(".find-input");
		event({ type: "message_end", messageId: "provider-block-presentation", message: { role: "assistant", content: [{ type: "redactedThinking", data: "encrypted-hidden-payload" }, { type: "text", text: "Visible assistant result" }] } });
		check(!document.body.textContent?.includes("encrypted-hidden-payload"), "Encrypted thinking leaked into readable unknown fallback");
		for (const query of ["unique-text-evidence", "unique-object-evidence"]) {
			window.getSelection()?.removeAllRanges(); search.value = query;
			document.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
			await settle();
			equal(element(".find-status").textContent, "No matches", `Raw evidence became searchable: ${query}`);
		}
		copy(evidence, JSON.stringify({ vendorFact: "unique-text-evidence" }, null, 2), "Copy structured evidence (JSON)");
		copy(block, "ordinary output");
		check(!evidence.textContent?.includes("opaque-signature"), "Provider signature leaked as meaningful evidence");
	});
	for (const kind of ["root tool", "child tool", "child message"] as const) {
		run(`${kind} prior diagnostics keep open JSON and selection through appends and removals`, () => {
			const owned = kind === "root tool" ? undefined : owner();
			if (owned) owned.launch.open = true;
			const id = `prior-evidence-${++sequence}`;
			const { content, ...metadata } = assistant("Unchanged result text");
			const url = "https://example.invalid/evidence";
			const evidence = (mark: string) => ({
				...(kind === "child message" ? metadata : {}),
				details: { vendor: { mark, context: ["  whitespace  ", "two\nlines", url] } },
			});
			const update = (mark: string) => {
				const result = { ...evidence(mark), content };
				if (kind === "child message") owned!.raw({ type: "message_end", messageId: id, message: result });
				else (owned?.raw ?? event)({ type: "tool_execution_end", toolCallId: id, toolName: "unregistered_diagnostics", result });
			};
			const [a, b, c, d] = ["evidence-alpha", "evidence-beta", "evidence-gamma", "evidence-delta"];
			update(a);
			update(b);
			const scope = kind === "child message" ? element(`${owned!.rows}[data-entry-id="message:assistant:${id}"]`) : card(owned ? `${owned.id}:${id}` : id);
			if (scope instanceof HTMLDetailsElement) scope.open = true;
			const history = element<HTMLDetailsElement>(".tool-output-history, .message-output-history", scope);
			history.open = true;
			const disclosure = element<HTMLDetailsElement>(".prior-diagnostics", history);
			const pre = disclosure.querySelector("pre")!;
			update(c);
			equal(pre.textContent, "", "Closed diagnostics must stay lazy when updated");
			disclosure.open = true;
			disclosure.dispatchEvent(new Event("toggle"));
			const json = (...marks: string[]) => JSON.stringify(marks.map(evidence), null, 2);
			equal(pre.textContent, json(a, b), "Open diagnostics must show the latest received JSON");
			const walker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
			let candidate = walker.nextNode();
			while (candidate && !candidate.textContent?.includes(b)) candidate = walker.nextNode();
			check(candidate instanceof Text, "Retained diagnostic text is missing");
			const node = candidate;
			const selectedText = node.data;
			const start = selectedText.indexOf(b);
			const selection = window.getSelection()!;
			selection.setBaseAndExtent(node, start, node, start + b.length);
			const expect = (...marks: string[]) => {
				equal(disclosure.querySelector("pre"), pre, "Live diagnostics replaced the disclosure body");
				equal(pre.textContent, json(...marks), "Live diagnostics must stay byte-for-byte JSON");
				check(node.isConnected && selection.anchorNode === node && selection.focusNode === node, "Live diagnostics replaced the selected text node");
				equal(node.data, selectedText, "Live diagnostics changed retained text");
				equal(selection.toString(), b, "Live diagnostics lost the selected text");
			};
			update(d); expect(a, b, c);
			update(a); expect(b, c, d);
			update(d); expect(b, c, a);
			update(c); expect(b, a, d);
			copy(disclosure, json(b, a, d), "Copy structured evidence (JSON)");
			if (kind !== "child message") equal(pre.querySelector(".ext-link")?.textContent, url, "Tool diagnostic links remain available");
			disclosure.open = false;
			disclosure.dispatchEvent(new Event("toggle"));
			update(d);
			equal(pre.textContent, "", "Closing must discard the rendered history");
			disclosure.open = true;
			disclosure.dispatchEvent(new Event("toggle"));
			equal(pre.textContent, json(b, a, c), "Reopening must draw the latest history");
		});
	}
	run("eval reconnect and independent cell change preserve historical interaction", async () => {
		const id = "eval-stability-presentation";
		const output = Array.from({ length: 80 }, (_, index) => `${index}: ${large.slice(0, 80)}`).join("\n");
		const cells = [{ index: 0, code: "print(1)", status: "complete", output, views: [] }, { index: 1, code: "print(2)", status: "complete", output: "second cell", views: [] }];
		const result = { content: [{ type: "text", text: `${output}\n\nsecond cell` }], details: { cells } };
		event({ type: "tool_execution_end", toolCallId: id, toolName: "eval", result });
		const tool = card(id); tool.open = true;
		const section = element(".eval-cell", tool);
		const pane = element("pre.out", section);
		const button = element<VscodeButton>('vscode-button[title="Copy raw cell output"]', section);
		await button.updateComplete;
		button.focus();
		pane.scrollTop = 48;
		equal(pane.scrollTop, 48, "Fixture must have scrollable eval output");
		const range = document.createRange(); range.selectNodeContents(pane); window.getSelection()?.removeAllRanges(); window.getSelection()?.addRange(range);
		resetFixture({ messages: [{ role: "toolResult", toolCallId: id, toolName: "eval", ...structuredClone(result) }] });
		equal(element(".eval-cell", tool), section, "Reconnect rebuilt eval cell");
		equal(document.activeElement, button, "Reconnect lost eval focus");
		equal(window.getSelection()?.toString(), output, "Reconnect lost eval selection");
		equal(pane.scrollTop, 48, "Reconnect lost eval local scroll");
		event({ type: "tool_execution_end", toolCallId: id, toolName: "eval", result: { details: { cells: [structuredClone(cells[0]), { ...cells[1], output: "changed second cell" }] } } });
		equal(element(".eval-cell", tool), section, "Independent cell update rebuilt historical cell");
		equal(window.getSelection()?.toString(), output, "Independent cell update lost historical selection");
		equal(document.activeElement, button, "Independent cell update lost historical focus");
	});
	run("unchanged structured returns and yields avoid repeated serialization", () => {
		const payload = { payload: large };
		for (const variant of ["structured", "yield"]) {
			const id = `structured-perf-${variant}`;
			const fields = variant === "structured" ? { result: { structuredOutput: { data: payload } } } : { progress: { id, status: "completed", extractedToolData: { yield: [{ data: payload }] } } };
			event({ type: "subagent_lifecycle", payload: { id, status: "completed", ...fields } });
			const result = [...document.querySelectorAll(`.transcript > .sa-entry[data-agent-id="${id}"] .sa-entry-content`)].find(body => body.textContent?.includes(large));
			check(result, "Missing the task output row");
			const stringify = JSON.stringify;
			let calls = 0;
			JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => { calls++; return Reflect.apply(stringify, JSON, args); }) as typeof JSON.stringify;
			try {
				for (let index = 0; index < 40; index++) event({ type: "subagent_progress", payload: { id, ...structuredClone(fields), progress: { ...("progress" in fields ? fields.progress : {}), id, status: "completed", toolCount: index } } });
				equal(calls, 0, "Unchanged structured returns serialized per progress update");
				check(result.isConnected && result.textContent?.includes(large), "Progress lost full structured output");
			} finally { JSON.stringify = stringify; }
		}
	});
	run("native wait result spans reference one owned delivery and retain new diagnostics", () => {
		const id = "CanonicalWaitOwner";
		event({ type: "subagent_lifecycle", payload: { id, status: "started" } });
		const delivered = "UNIQUE NATIVE WAIT DELIVERED OUTPUT";
		const nativeEnvelope = [`<task-result id="${id}" agent="task" status="completed" duration="1.0s">`, "", "<output>", delivered, "</output>", "</task-result>"].join("\n");
		const job = { id: "canonical-job", type: "task", status: "completed", label: "Canonical output", agentUrlId: id, resultText: nativeEnvelope };
		const text = ["## Completed (1)", "", "### canonical-job [task] — completed", "Label: Canonical output", `Agent: agent://${id}, history://${id}`, "Delivery: delivered directly to wait.", "```", nativeEnvelope, "```"].join("\n");
		for (const [callId, suffix] of [["canonical-wait-one", ""], ["canonical-wait-two", "\nNew wait diagnostic remains distinct"]]) {
			event({ type: "tool_execution_end", toolCallId: callId, toolName: "wait", result: { content: [{ type: "text", text: text + suffix }], details: { op: "wait", jobs: [job] } } });
			const tool = card(callId);
			check(element(".tool-output", tool).classList.contains("hidden"), "Canonical wait envelope duplicated owned output");
			check(element(".tool-wait-output", tool).querySelector('[data-agent-target="CanonicalWaitOwner"]'), "Wait delivery owner reference absent");
			check(!tool.querySelector(".wait-raw-evidence:not(.hidden)"), "Raw wait disclosure and copy are off by default");
			check(!element(".tool-wait-output", tool).textContent?.includes(delivered), "Owned output repeated in readable wait view");
			if (suffix) check(element(".tool-wait-output", tool).textContent?.includes("New wait diagnostic remains distinct"), "New wait diagnostic was deduplicated");
		}
		const owner = element<HTMLDetailsElement>('.transcript > .subagent[data-agent-id="CanonicalWaitOwner"]');
		const deliveredParagraphs = [...document.querySelectorAll('.transcript > .sa-entry[data-agent-id="CanonicalWaitOwner"] .sa-entry-content p')].filter(node => node.textContent === delivered);
		equal(deliveredParagraphs.length, 1, "Repeated wait must retain exactly one complete owned delivery");
		const wait = card("canonical-wait-two");
		wait.open = true;
		element<HTMLButtonElement>('.tool-wait-output [data-agent-target="CanonicalWaitOwner"]', wait).click();
		check(!owner.open && document.activeElement === deliveredParagraphs[0].closest(".sa-entry"), "Canonical delivery link did not focus the flat delivery independently of its launch");
		check(!owner.querySelector(".sa-result-evidence:not([hidden])"), "Redundant agent envelope is off by default");
		configureEvidence({ wait: { showCompleteArguments: true }, task: { showRawResultEvidence: true } });
		check(!wait.querySelector(".wait-raw-evidence:not(.hidden)"), "Wait arguments or task raw evidence do not enable raw wait output");
		owner.open = true;
		const rawDelivery = element<HTMLDetailsElement>(".sa-result-evidence:not([hidden])", owner);
		check(!rawDelivery.open && !rawDelivery.querySelector("pre")?.textContent, "Enabled raw agent envelope remains lazy until inspection");
		copy(rawDelivery, nativeEnvelope, "Copy exact received text");
		configureEvidence({ wait: { showRawResultEvidence: true } });
		check(rawDelivery.hidden, "Wait raw evidence does not enable the redundant task envelope");
		const waitRaw = element<HTMLDetailsElement>(".wait-raw-evidence:not(.hidden) .wait-raw-output", wait);
		check(waitRaw.checkVisibility() && !waitRaw.open && !waitRaw.querySelector("pre")?.textContent, "Raw wait disclosure is visible but lazy after opt-in");
		const completeWaitText = text + "\nNew wait diagnostic remains distinct";
		equal(element("pre", waitRaw).textContent, JSON.stringify([{ type: "text", text: completeWaitText }], null, 2), "Raw disclosure retains the complete wait result");
		copy(wait, completeWaitText, "Copy raw wait output");
		check(deliveredParagraphs[0].isConnected && deliveredParagraphs[0].checkVisibility(), "Toggling evidence must not disturb the normal agent delivery");
		event({ type: "tool_execution_end", toolCallId: "wait-without-owned-delivery", toolName: "wait", result: { content: "Fallback wait result", details: { op: "wait" } } });
		const fallback = card("wait-without-owned-delivery");
		check(!fallback.querySelector(".wait-raw-evidence:not(.hidden)"), "Fallback wait output does not need a duplicate raw disclosure");
		copy(element(".tool-output:not(.hidden)", fallback), "Fallback wait result");
		configureEvidence();
		check(!wait.querySelector(".wait-raw-evidence:not(.hidden)"), "Clearing the raw wait option hides disclosure and copy again");
		const laterEnvelope = nativeEnvelope.replace(delivered, "A later result for the same owner");
		const laterJob = { ...job, resultText: laterEnvelope };
		event({ type: "tool_execution_end", toolCallId: "later-native-delivery", toolName: "wait", result: {
			content: [{ type: "text", text: text.replace(nativeEnvelope, laterEnvelope) }], details: { op: "wait", jobs: [laterJob] },
		} });
		check(!owner.querySelector(".sa-result-evidence:not([hidden])"), "A later delivery must not expose an earlier redundant envelope");
		configureEvidence({ task: { showRawResultEvidence: true } });
		const envelopes = owner.querySelectorAll<HTMLDetailsElement>(".sa-result-evidence:not([hidden])");
		equal(envelopes.length, 2, "Both distinct deliveries remain inspectable on opt-in");
		copy(envelopes[1], laterEnvelope, "Copy exact received text");
		configureEvidence();
		const rawOnly = "An unprojectable agent delivery diagnostic";
		event({ type: "subagent_lifecycle", payload: { id: "RawOnlyWaitOwner", status: "failed", result: { rawEnvelope: rawOnly } } });
		const fallbackOwner = element<HTMLDetailsElement>('[data-agent-id="RawOnlyWaitOwner"]');
		fallbackOwner.open = true;
		const fallbackEnvelope = element<HTMLDetailsElement>(".sa-result-evidence", fallbackOwner);
		check(fallbackEnvelope.checkVisibility(), "An irreplaceable agent envelope remains available with raw evidence off");
		copy(fallbackEnvelope, rawOnly, "Copy exact received text");
	});
	run("native running poll duration changes remain compact without hiding diagnostics", () => {
		for (const [id, durationMs, duration] of [["native-poll-one", 1000, "1.0s"], ["native-poll-two", 2000, "2.0s"]] as const) {
			const text = `## Still Running (1)\n\n- \`native-poll-job\` [task] — Native worker — ${duration} · 1 req`;
			event({ type: "tool_execution_end", toolCallId: id, toolName: "wait", result: { content: [{ type: "text", text }], details: { op: "wait", jobs: [{ id: "native-poll-job", type: "task", status: "running", label: "Native worker", durationMs, requests: 1 }] } } });
		}
		const second = card("native-poll-two");
		check(second.closest(".wait-repeat"), "Native timing-only poll was not compacted");
		copy(element(".tool-output", second), "## Still Running (1)\n\n- `native-poll-job` [task] — Native worker — 2.0s · 1 req");
		event({ type: "tool_execution_end", toolCallId: "native-poll-two", toolName: "wait", result: { details: { lateDiagnostic: "New poll diagnostic" } } });
		check(!second.closest(".wait-repeat"), "Late native poll diagnostic remains labeled unchanged");
	});
	run("historical reading position stays fixed during a new tail update", async () => {
		event({ type: "message_end", messageId: "historical-reader-fixture", message: assistant("Historical evidence.\n\n".repeat(60)) });
		const transcript = element(".transcript");
		const oldHeight = transcript.style.height;
		transcript.style.height = "240px"; transcript.style.flex = "none";
		await settle();
		transcript.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
		transcript.scrollTop = 0; transcript.dispatchEvent(new Event("scroll"));
		flush();
		check(transcript.scrollHeight - transcript.clientHeight > 80, "Historical fixture must exceed follow threshold");
		const top = transcript.scrollTop;
		event({ type: "message_update", messageId: "tail-follow-presentation", message: { role: "assistant", content: [{ type: "text", text: `New streaming tail ${large}` }] } });
		equal(transcript.scrollTop, top, "New tail pulled historical reader away");
		transcript.style.height = oldHeight; transcript.style.flex = "";
	});
	run("Follow output survives earlier reflow and resumes only through the toggle", async () => {
		const transcript = element(".transcript");
		const follow = element<HTMLButtonElement>('button[aria-label="Follow output"]');
		const { height, flex } = transcript.style;
		const pressed = () => follow.getAttribute("aria-pressed");
		const tailGap = () => transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop;
		const append = (label: string) => {
			const message = assistant(Array.from({ length: 20 }, (_, i) => `${label} paragraph ${i + 1}.`).join("\n\n"));
			event({ type: "message_end", messageId: `follow-output-${label}`, message });
		};
		try {
			transcript.style.height = "240px";
			transcript.style.flex = "none";
			if (pressed() === "false") follow.click();
			append("Initial output");
			check(transcript.scrollTop > 0 && tailGap() <= 1, "Fixture must start following at a scrollable tail");
			const earlier = transcript.querySelector<HTMLElement>(".msg.assistant")!;
			const beforeClamp = transcript.scrollTop;
			const beforeHeight = transcript.scrollHeight;
			earlier.style.display = "none";
			check(transcript.scrollTop < beforeClamp, "Fixture must clamp the viewport upward");
			earlier.style.display = "";
			earlier.style.height = `${beforeHeight + 500}px`;
			check(transcript.scrollHeight > beforeHeight, "Fixture must grow the earlier row beyond its original height");
			transcript.dispatchEvent(new Event("scroll"));
			flush();
			equal(pressed(), "true", "An earlier row reflow must not pause follow");
			check(tailGap() <= 1, "Follow restores the tail after reflow");
			earlier.style.height = "";
			append("Output after reflow");
			await settle();

			const pausedTop = transcript.scrollTop;
			follow.click();
			transcript.dispatchEvent(new Event("scroll"));
			equal(pressed(), "false", "Clicking at the tail must pause follow");
			append("Output while paused");
			equal(transcript.scrollTop, pausedTop, "Appended output must not move a paused viewport");
			check(tailGap() > 1, "The paused output must extend past the viewport");
			equal(pressed(), "false", "Appending output must not resume follow");

			transcript.scrollTop = transcript.scrollHeight;
			transcript.dispatchEvent(new Event("scroll"));
			equal(pressed(), "false", "Scrolling to the end must leave follow paused");
			follow.click();
			flush();
			equal(pressed(), "true", "The toggle resumes follow");
			const resumedTop = transcript.scrollTop;
			append("Output after resuming");
			check(transcript.scrollTop > resumedTop && tailGap() <= 1, "After resuming, the viewport must follow appended output");
			const priorExtent = transcript.scrollHeight;
			const newest = [...transcript.querySelectorAll<HTMLElement>(".msg.assistant")].at(-1)!;
			newest.style.display = "none";
			check(transcript.scrollHeight < priorExtent && tailGap() <= 1, "Temporarily removing a row clamps the tail");
			newest.style.display = "";
			equal(transcript.scrollHeight, priorExtent, "The layout restores the same scroll extent");
			transcript.dispatchEvent(new Event("scroll"));
			flush();
			equal(pressed(), "true", "A late clamp after a new live extent must not pause Follow");
			equal(tailGap(), 0, "Follow corrects the late clamp");
			transcript.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
			transcript.scrollTop -= 100;
			transcript.dispatchEvent(new Event("scroll"));
			equal(pressed(), "false", "Scrolling up still pauses follow");
		} finally {
			transcript.style.height = height;
			transcript.style.flex = flex;
		}
	});
	run("both task result blocks expose distinct pointer-reachable source and code copies", async () => {
		const toolCallId = "task-source-copy";
		const firstCode = ["  run();", "\tend();  "].join("\n");
		const secondCode = ["\tcheck();", "  finish();  "].join("\n");
		const first = ["```ts", firstCode, "```", "", "First **section**", ""].join("\n");
		const second = ["```ts", secondCode, "```", "", "Second _section_", "", "- Item with trailing spaces  ", ""].join("\n");
		event({ type: "tool_execution_end", toolCallId, toolName: "task", result: { content: [first, second].map(text => ({ type: "text", text })) } });
		const task = card(toolCallId);
		task.open = true;
		task.dispatchEvent(new Event("toggle"));
		flush();
		await updated();
		const blocks = [...task.querySelectorAll<HTMLElement>(".tool-output > .content-block")];
		equal(blocks.length, 2, "Both task output blocks remain separately inspectable");
		for (const [index, [raw, code]] of [[first, firstCode], [second, secondCode]].entries()) {
			const actions = [...blocks[index].querySelectorAll<HTMLElement>('[title^="Copy"]')].filter(action => action.title !== "Copy code");
			equal(actions.length, 1, "Each Markdown block has one exact-source action");
			check(!actions[0].closest(".code-head"), "The source action stays outside the code header");
			const beforeSource = posted.length;
			await pointerClick(actions[0]);
			checkCopy(beforeSource, raw);
			const beforeCode = posted.length;
			await pointerClick(element('.code-head [title="Copy code"]', blocks[index]));
			checkCopy(beforeCode, code);
		}
	});

	run("formatted section copy remains distinct from exact raw ANSI output", () => {
		const raw = "\u001b[31mraw colored section\u001b[0m";
		const formatted = "**Readable section**";
		event({ type: "tool_execution_end", toolCallId: "formatted-copy-presentation", toolName: "eval", result: { content: [{ type: "text", text: raw }], details: { cells: [{ index: 0, code: "print(section)", status: "complete", output: raw, views: [{ text: raw, view: { kind: "markdown", text: formatted } }] }] } } });
		const tool = card("formatted-copy-presentation");
		copy(tool, formatted, "Copy formatted output (Markdown)");
		copy(tool, raw, "Copy raw cell output");
		equal(element(".tool-eval-output strong", tool).textContent, "Readable section", "Formatted section must render Markdown");
	});
	for (const nested of [false, true]) {
		run(`${nested ? "nested" : "root"} native edit shows one proposed changes disclosure and replaces only matching file diffs`, () => {
			const owned = nested ? owner() : undefined;
			const send = owned?.raw ?? event;
			const id = `native-mixed-edit-${++sequence}`;
			const call = { toolCallId: id, toolName: "edit" };
			const key = owned ? `${owned.id}:${id}` : id;
			const numberedPatch = [" 8|context", "-9|previous text", "+9|numbered proposal", " 10|after"].join("\n");
			const rawPatch = ["@@ -1 +1 @@", "-before", "+  raw proposed text\t ", "\\ No newline at end of file", ""].join("\n");
			const error = "Cannot match the anchor in error.ts";
			const files = [
				{ path: "numbered.ts", diff: numberedPatch, firstChangedLine: 9, op: "update" },
				{ path: "uncommitted.ts", diff: rawPatch, firstChangedLine: 1, op: "update" },
				{ path: "error.ts", error },
			];
			send({ type: "tool_stream_update", ...call, update: { generation: 3, streaming: true, files } });
			const original = card(key);
			original.open = false;
			const summaryOutcome = element(":scope > summary .tool-outcome", original);
			check(!summaryOutcome.hidden, "A closed edit must expose the provisional outcome");
			equal(summaryOutcome.textContent, "Provisional", "A closed edit must identify provisional evidence in text");
			check(!original.querySelector(".tool-diffs .dl") && !original.querySelector(".tool-output")?.textContent, "A preview-only batch must not be presented as a final result");
			const preview = element<HTMLDetailsElement>(".tool-preview:not(.hidden)", original);
			equal(element("summary", preview).textContent, "Proposed changes", "Native disclosure label");
			check(!preview.open, "Preview receipt must not open its own disclosure");
			equal(element('[aria-label="numbered.ts"] .dl.add .tx', preview).textContent, "numbered proposal", "Numbered diff content");
			equal(element('[aria-label="uncommitted.ts"] .edit-patch', preview).textContent, rawPatch, "Unnumbered patch preserves headers, whitespace and trailing newline");
			check(element('[aria-label="error.ts"] .error', preview).textContent?.includes(error), "Native per-file errors must remain readable");
			send({ type: "tool_execution_start", ...call, args: { path: "numbered.ts" } });
			const finalRaw = ["@@ -1 +1 @@", "-old", "+final raw patch"].join("\n");
			send({ type: "tool_execution_end", ...call, result: { content: [{ type: "text", text: "Confirmed final output" }], details: { perFileResults: [
				{ path: "./numbered.ts", diff: ["-9|previous text", "+9|final numbered result"].join("\n") },
				{ path: "error.ts", diff: finalRaw },
			] } } });
			equal(card(key), original, "Completion must use the original card");
			check(!original.open && !preview.open, "Completion must not open closed disclosures");
			equal(element(".tool-preview:not(.hidden)", original), preview, "Completion must retain the original preview disclosure");
			equal(document.querySelectorAll(`[data-tool-call-id="${key}"]`).length, 1, "Edit must produce one owned card");
			check(!summaryOutcome.hidden, "A closed edit must expose the completed outcome");
			equal(summaryOutcome.textContent, "Completed", "A closed edit must identify completion in text");
			equal(element(".tool-diffs .dl.add .tx", original).textContent, "final numbered result", "Final diff is separate");
			equal(element(".tool-diffs .edit-patch", original).textContent, finalRaw, "Unnumbered final patch must not be discarded");
			equal(element(".tool-output", original).textContent, "Confirmed final output", "Final output is separate");
			check(!preview.querySelector('[aria-label="numbered.ts"]') && preview.textContent?.includes(error), "Matching final diff removes its provisional patch, not another file's patch or a unique diagnostic");
			equal(element('[aria-label="uncommitted.ts"] .edit-patch', preview).textContent, rawPatch, "Unmatched patch must remain");
		});
	}
	run("numbered proposed and final patches show uncounted boundary and interior omissions", async () => {
		const call = { toolCallId: "omitted-edit-context", toolName: "edit" };
		const path = "/project/omitted.ts";
		const diff = ["…", "  9|a", "- 10|b", "+ 10|B", "…", " 40|c", "-41|d", "…"].join("\n");
		const files = [{ path, diff, firstChangedLine: 10 }];
		event({ type: "tool_execution_start", ...call, args: { path } });
		event({ type: "tool_stream_update", ...call, update: { generation: 1, streaming: true, files } });
		const edit = card(call.toolCallId);
		edit.open = true;
		edit.dispatchEvent(new Event("toggle"));
		const proposal = element<HTMLDetailsElement>(".tool-preview:not(.hidden)", edit);
		proposal.open = true;
		proposal.dispatchEvent(new Event("toggle"));
		flush();
		function checkGaps(pane: HTMLElement): void {
			const children = [...pane.children];
			equal(children.map(row => row.classList.contains("gap") ? "gap" : "line").join(","), "gap,line,line,line,gap,line,line,gap", "Leading, 10-to-40 and trailing omissions stay in their original positions");
			for (const gap of pane.querySelectorAll(".gap")) equal(gap.textContent, "⋯ Lines omitted", "Numbered patches do not supply a count of omitted lines");
		}
		const proposed = element(".proposed-file .diff", proposal);
		checkGaps(proposed);
		const line = element(".dl.add", proposed);
		check(!line.querySelector("button, vscode-button") && !line.title && getComputedStyle(line).cursor !== "pointer", "Proposed lines have no navigation affordance");
		const before = posted.length;
		await pointerClick(element(".tx", line));
		check(!posted.slice(before).some(post => post.type === "openFile"), "Clicking proposed code must not open a live line");
		event({ type: "tool_execution_end", ...call, result: { content: [], details: { perFileResults: files } } });
		checkGaps(element(".tool-diffs .diff", edit));
	});

	function computedEdit(toolCallId: string, file: string, diff: Data, companion?: { toolCallId: string; file: string; diff: Data }): HTMLDetailsElement {
		const generation = 2;
		const revision = 1;
		const edits = [{ toolCallId, file, diff }, ...(companion ? [companion] : [])];
		resetFixture({ diffGeneration: generation, inlineDiffSources: edits.map(edit => ({ toolCallId: edit.toolCallId, revision, paths: [edit.file] })) });
		for (const edit of edits) {
			const call = { toolCallId: edit.toolCallId, toolName: "edit" };
			event({ type: "tool_execution_start", ...call, args: { path: edit.file } });
			event({ type: "tool_execution_end", ...call, result: { content: [] } });
			const current = card(edit.toolCallId);
			current.open = true;
			current.dispatchEvent(new Event("toggle"));
			window.dispatchEvent(new MessageEvent("message", { data: { type: "diffs", toolCallId: edit.toolCallId, revision, generation, diffs: { [edit.file]: edit.diff } } }));
			flush();
		}
		return card(toolCallId);
	}

	run("the final diff gutter opens new-side lines by Enter and Space, never removed lines", async () => {
		const toolCallId = "shortened-edit";
		const path = "/project/shortened.ts";
		const edit = computedEdit(toolCallId, path, { added: 0, removed: 5, trailing: 0, hunks: [
			{ oldStart: 1, newStart: 1, skipped: 0, lines: [1, 2, 3].map(o => ({ t: "-", o, s: `Removed head ${o}` })) },
			{ oldStart: 10, newStart: 7, skipped: 6, lines: [
				...[7, 8, 9].map(n => ({ t: " ", o: n + 3, n, s: `Live context ${n}` })),
				{ t: "-", o: 13, s: "Removed tail 13" }, { t: "-", o: 14, s: "Removed tail 14" },
			] },
		] });
		const diff = element(".tool-diffs .diff", edit);
		equal(element(".gap", diff).textContent, "⋯ 6 unchanged lines", "A computed diff still shows the exact unchanged count");
		await updated();
		for (const [key, line] of [["Enter", 8], ["Space", 9]] as const) {
			const gutter = element<HTMLButtonElement>(`button[aria-label="Open at line ${line}"]`, diff);
			await tabTo(gutter);
			checkThemedFocus(gutter, `Diff line ${line}`);
			const before = posted.length;
			await browserStep(key);
			const opens = posted.slice(before).filter(post => post.type === "openFile");
			check(opens.length === 1 && opens[0].path === path && opens[0].line === line, `${key} must open the selected new-side line ${line}`);
			checkThemedFocus(gutter, `Diff line ${line} after ${key}`);
		}
		const beforeGutterClick = posted.length;
		await pointerClick(element('button[aria-label="Open at line 7"]', diff));
		const pointerOpens = posted.slice(beforeGutterClick).filter(post => post.type === "openFile");
		check(pointerOpens.length === 1 && pointerOpens[0].path === path && pointerOpens[0].line === 7, "The neighboring context gutter opens its new-side line by pointer");
		const liveCode = element(".dl.ctx .tx", diff);
		check(getComputedStyle(liveCode).userSelect !== "none", "Keeping navigation in the gutter leaves code selectable");
		const beforeCodeClick = posted.length;
		await pointerClick(liveCode);
		check(!posted.slice(beforeCodeClick).some(post => post.type === "openFile"), "Clicking the code itself must not open the file");
		for (const removed of [...diff.querySelectorAll<HTMLElement>(".dl.del")].slice(-2)) {
			const text = element(".tx", removed);
			check(!removed.querySelector("button, [title], [tabindex]") && !removed.title && getComputedStyle(text).cursor !== "pointer", "Removed tail rows have no navigation affordance");
			const before = posted.length;
			await pointerClick(text);
			check(!posted.slice(before).some(post => post.type === "openFile"), "A removed tail row must not request a live line");
		}
		const nativeDiff = element('[title="Open in VS Code\'s diff editor"]', edit);
		const before = posted.length;
		await pointerClick(nativeDiff);
		check(posted.slice(before).some(post => post.type === "openDiff" && post.toolCallId === toolCallId && post.path === path), "Historical Diff remains available for removed lines");
	});

	for (const key of ["Enter", "Space"] as const) {
		run(`${key} on Show more focuses the diff and reveals its first new row`, async () => {
			const toolCallId = `expand-diff-${key}`;
			const file = "/project/large-edit.ts";
			const lines = Array.from({ length: 120 }, (_, index) => ({ t: "+", n: index + 1, s: `Added line ${index + 1}` }));
			const changes = { added: lines.length, removed: 0, trailing: 0, hunks: [{ oldStart: 1, newStart: 1, skipped: 0, lines }] };
			const companion = "diff-stays-collapsed";
			const edit = computedEdit(toolCallId, file, changes, key === "Enter" ? { toolCallId: companion, file: "/project/collapsed.ts", diff: changes } : undefined);
			const diff = element(".tool-diffs .diff", edit);
			const more = element<VscodeButton>(".show-more", diff);
			const firstNew = diff.querySelectorAll(".dl").length;
			check(firstNew > 0 && firstNew < lines.length, "The diff starts with a bounded preview");
			await updated();
			const collapsedMax = diff.scrollHeight - diff.clientHeight;
			more.focus();
			equal(document.activeElement, more, "Expansion begins from the focused Show more button");
			await browserStep(key);
			equal(document.activeElement, diff, "Keyboard expansion keeps focus in the diff pane");
			const resumed = diff.querySelectorAll(".dl")[firstNew];
			equal(element(".tx", resumed).textContent, lines[firstNew].s, "The first newly inserted line follows the preview");
			const conversationPane = conversation();
			const boundary = resumed.getBoundingClientRect();
			const pane = diff.getBoundingClientRect();
			const viewport = conversationPane.getBoundingClientRect();
			check(boundary.top >= Math.max(pane.top, viewport.top) - 1 && boundary.bottom <= Math.min(pane.bottom, viewport.bottom) + 1, "The first new line is visible inside both the diff and the conversation");

			if (key === "Enter") {
				const collapsed = element(".tool-diffs .diff", card(companion));
				element("vscode-button.show-more", collapsed);
				const collapsedCount = collapsed.querySelectorAll(".dl").length;
				collapsed.scrollTop = 42;
				equal(collapsed.scrollTop, 42, "The second preview must scroll without expanding");
				diff.scrollTop = diff.scrollHeight;
				const expandedOffset = diff.scrollTop;
				check(collapsedMax > 0 && expandedOffset > collapsedMax, "The saved expanded offset must exceed the original preview's scroll range");
				conversationPane.focus({ preventScroll: true });
				for (let index = 0; index < 60; index++) event({ type: "message_end", messageId: `after-diff-${index}`, message: assistant(`Later result ${index}.`) }, false);
				const jumpLatest = element<HTMLButtonElement>('.header [aria-label="Jump to latest"]');
				await nextPaint();
				check(!jumpLatest.disabled, "Jump to latest must be available after appending the eviction tail");
				jumpLatest.click();
				await nextPaint();
				const scrollport = conversationPane;
				check(atTail(scrollport), `Jump to latest must resume tail eviction (scrollTop=${scrollport.scrollTop}, scrollHeight=${scrollport.scrollHeight}, focus=${document.activeElement?.outerHTML.slice(0, 100)})`);
				await observe(`both diffs to leave the mounted transcript (tail=${atTail(scrollport)}, scrollTop=${scrollport.scrollTop}, expanded=${edit.isConnected}, collapsed=${collapsed.isConnected}, focus=${document.activeElement?.outerHTML.slice(0, 100)}, rowKeys=${JSON.stringify([...scrollport.querySelectorAll<HTMLElement>(":scope > [data-row-key]")].map(row => row.dataset.rowKey))})`, () => !edit.isConnected && !collapsed.isConnected);
				conversationPane.focus({ preventScroll: true });
				await browserStep("Home");
				const restored = (id: string) => conversationPane.querySelector<HTMLElement>(`[data-tool-call-id="${id}"] .tool-diffs .diff`);
				const [expandedPane, collapsedPane] = await observe("both retained diffs to remount", () => {
					const expanded = restored(toolCallId);
					const preview = restored(companion);
					return expanded && preview ? [expanded, preview] as const : undefined;
				});
				check(expandedPane !== diff && collapsedPane !== collapsed, "Both remounts must replace the evicted diff DOM");
				check(!expandedPane.querySelector(".show-more") && expandedPane.querySelectorAll(".dl").length === lines.length, "The expanded diff lost its tail on remount");
				equal(element(".dl:last-child .tx", expandedPane).textContent, lines.at(-1)?.s, "The last expanded line survives eviction");
				equal(expandedPane.scrollTop, expandedOffset, "The expanded diff lost its saved offset");
				check(collapsedPane.querySelector("vscode-button.show-more") && collapsedPane.querySelectorAll(".dl").length === collapsedCount, "Scrolling a collapsed diff must not expand it on remount");
				equal(collapsedPane.scrollTop, 42, "The still-collapsed diff lost its saved offset");
				equal(document.activeElement, conversationPane, "Neither diff remount may steal focus from Conversation");
			}
		});
	}
	run("collapsing inline edits preserves the preview's scroll position through eviction", async () => {
		const lines = Array.from({ length: 120 }, (_, index) => ({ t: "+", n: index + 1, s: `Collapsed line ${index + 1}` }));
		const edit = computedEdit("collapsed-scrolled-edit", "/project/collapsed-scrolled.ts", { added: lines.length, removed: 0, trailing: 0, hunks: [{ oldStart: 1, newStart: 1, skipped: 0, lines }] });
		const transcript = conversation();
		const pane = element(".tool-diffs .diff", edit);
		const preview = pane.querySelector<VscodeButton>("vscode-button.show-more");
		const scrollport = transcript;
		check(preview && pane.querySelectorAll(".dl").length < lines.length, "The inline diff must begin as a capped preview");
		await updated();
		const maximum = pane.scrollHeight - pane.clientHeight;
		const offset = Math.min(42, maximum);
		check(offset > 0, "The preview must have a scrollable collapsed range");
		pane.scrollTop = offset;
		equal(pane.scrollTop, offset, "The collapsed preview must scroll");
		const rowCount = pane.querySelectorAll(".dl").length;
		transcript.focus({ preventScroll: true });
		for (let index = 0; index < 60; index++) event({ type: "message_end", messageId: `after-collapsed-diff-${index}`, message: assistant(`Later collapsed result ${index}.`) }, false);
		const jumpLatest = element<HTMLButtonElement>('.header [aria-label="Jump to latest"]');
		await nextPaint();
		check(!jumpLatest.disabled, "Jump to latest must be available after appending the eviction tail");
		jumpLatest.click();
		await nextPaint();
		check(atTail(scrollport), `Jump to latest must resume tail eviction (scrollTop=${scrollport.scrollTop}, scrollHeight=${scrollport.scrollHeight}, focus=${document.activeElement?.outerHTML.slice(0, 100)})`);
		transcript.focus({ preventScroll: true });
		await browserStep("Home");
		const restored = await observe(`the collapsed preview to remount at its prior offset (tail=${atTail(scrollport)}, scrollTop=${scrollport.scrollTop}, connected=${edit.isConnected}, focus=${document.activeElement?.outerHTML.slice(0, 100)})`, () => {
			const replacement = transcript.querySelector<HTMLElement>('[data-tool-call-id="collapsed-scrolled-edit"] .tool-diffs .diff');
			return replacement?.isConnected ? replacement : undefined;
		});
		check(restored !== pane && restored.querySelector("vscode-button.show-more") && restored.querySelectorAll(".dl").length === rowCount,
			"Scrolling a collapsed preview must not expand it during remount");
		equal(restored.scrollTop, offset, "The collapsed preview's offset must survive eviction");
		equal(document.activeElement, transcript, "Remounting a collapsed preview must not steal focus");
	});

	run("Find reveals the last line of a capped diff without expanding another diff", async () => {
		const lines = Array.from({ length: 100 }, (_, index) => ({ t: "+", n: index + 1, s: `const value${index} = ${index};` }));
		const patch = (lines: readonly { t: string; n: number; s: string }[]) => ({ added: lines.length, removed: 0, trailing: 0, hunks: [{ oldStart: 1, newStart: 1, skipped: 0, lines }] });
		const unrelatedId = "other-capped-edit";
		const edit = computedEdit("find-capped-edit", "/project/capped.ts", patch(lines), {
			toolCallId: unrelatedId, file: "/project/sibling.ts", diff: patch(lines.map(line => ({ ...line, s: line.s.replace("value", "other") }))),
		});
		const pane = element(".tool-diffs .diff", edit);
		const unrelated = element(".tool-diffs .diff", card(unrelatedId));
		for (const preview of [pane, unrelated]) {
			equal(preview.querySelectorAll(".dl").length, 80, "The computed diff must start capped at 80 lines");
			check(!preview.querySelector('[aria-label="Open at line 100"]'), "Line 100 must start unmounted");
		}
		const search = element<VscodeTextfield>(".find-input");
		search.value = "value99";
		try {
			document.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
			await settle();
			equal(element(".find-status").textContent, "1/1", "Find counts the exact hidden code match");
			const line = element(".dl:has([aria-label=\"Open at line 100\"])", pane);
			const hit = element(".tx mark.current", line);
			equal(hit.textContent, "value99", "Find highlights the identifier on line 100");
			equal(element(".tx", line).textContent, "const value99 = 99;", "Find preserves the rest of the code line");
			const bounds = hit.getBoundingClientRect();
			const clip = pane.getBoundingClientRect();
			check(bounds.height > 0 && bounds.top >= clip.top && bounds.bottom <= clip.bottom, "Find scrolls the active hit into the diff pane");
			check(!pane.querySelector(".show-more") && unrelated.querySelector("vscode-button.show-more") && unrelated.querySelectorAll(".dl").length === 80, "Find expands only the diff with the selected hit");
		} finally {
			element('.find-bar [aria-label="Close find"]').click();
			search.value = "";
		}
	});

	run("same-conversation edit replay replaces existing previews with newer batches without reopening settled cards", () => {
		const conversationId = `native-preview-reconnect-${++sequence}`;
		const root = { toolCallId: "root-edit-reconnect", toolName: "edit" };
		const child = "child-edit-reconnect";
		const agent = "ReconnectEditWorker";
		const earlier = { generation: 4, streaming: true, files: [{ path: "reconnect.ts", diff: "+1|earlier proposed content" }] };
		const latest = { generation: 5, streaming: false, files: [{ path: "reconnect.ts", diff: "+1|latest proposed content" }] };
		const rootResult = [{ type: "text", text: "Root final result without a diff" }];
		const childResult = { content: [{ type: "text", text: "Nested final result with an error" }] };
		function reset(update: typeof earlier, childDone: boolean, fromRunning = false): void {
			const frame = { type: "tool_stream_update", ...root, update };
			const entry = { id: `tool:${child}`, kind: "tool", toolName: "edit", transportToolName: "edit", done: childDone, preview: update,
				...(childDone ? { isError: true, result: childResult } : {}) };
			const subagents = [{ type: "subagent_progress", payload: { id: agent, status: "running", transcript: { entries: [entry] } } }];
			const messages = [{ role: "toolResult", ...root, content: rootResult, timestamp: sequence }];
			const runningTools = fromRunning ? [{ ...root, preview: frame }] : [];
			window.dispatchEvent(new MessageEvent("message", { data: { type: "reset", conversationId, messages, state: null, changes: [], diffGeneration: 0, inlineDiffSources: [], inflight: null, runningTools, presentation: { statuses: {}, widgets: {} }, subagents, runtimeEvents: fromRunning ? [] : [frame] } }));
			flush();
		}
		reset(earlier, true);
		const originals = [card(root.toolCallId), card(`${agent}:${child}`)];
		const previews = originals.map(original => element<HTMLDetailsElement>(".tool-preview:not(.hidden)", original));
		for (const original of originals) original.open = false;
		for (const preview of previews) equal(element(".dl.add .tx", preview).textContent, "earlier proposed content", "Initial preview was restored");
		reset(latest, false);
		reset(earlier, false, true);
		for (const [index, original] of originals.entries()) {
			const preview = element<HTMLDetailsElement>(".tool-preview:not(.hidden)", original);
			equal(card(original.dataset.toolCallId!), original, "Reconnect must preserve card identity");
			equal(preview, previews[index], "Reconnect must preserve disclosure identity");
			check(!original.open && !preview.open, "Reconnect must not reopen a settled card or preview");
			equal(element(".dl.add .tx", preview).textContent, "latest proposed content", "Older replay must not replace the latest authoritative preview");
			equal(element(".tool-output", original).textContent, index ? childResult.content[0].text : rootResult[0].text, "Latest provisional evidence must not alter the terminal output");
			equal(element(":scope > summary .tool-outcome", original).textContent, index ? "Error" : "Completed", "Reconnect must not change a terminal outcome");
		}
	});
	run("reset restores a retained preview on the completed Read card", () => {
		const id = `read-replay-preview-${++sequence}`;
		const tool = { toolCallId: id, toolName: "read" };
		const preview = "Retained provisional read";
		const final = "Terminal read output";
		const messages = [{ role: "toolResult", ...tool, content: [{ type: "text", text: final }], timestamp: sequence }];
		const previewFrame = { type: "tool_stream_update", ...tool, update: { delta: preview } };
		function reset(runtimeEvents: Data[]): void {
			window.dispatchEvent(new MessageEvent("message", { data: { type: "reset", conversationId: id, messages, state: null, changes: [], diffGeneration: 0, inlineDiffSources: [], inflight: null, runningTools: [], presentation: { statuses: {}, widgets: {} }, subagents: [], runtimeEvents } }));
			flush();
		}
		reset([]);
		const original = card(id);
		toolStatus(original, "done", "Completed");
		equal(element(".tool-output", original).textContent, final, "The retained toolResult should supply final output");
		function assertRetainedPreview(): void {
			equal(card(id), original, "Preview replay replaced the completed Read card");
			equal(document.querySelectorAll(`[data-tool-call-id="${id}"]`).length, 1, "Preview replay duplicated the completed Read card");
			toolStatus(original, "done", "Completed");
			equal(element(".tool-output", original).textContent, final, "Preview replay changed terminal output");
			const disclosure = element<HTMLDetailsElement>(".tool-preview:not(.hidden)", original);
			check(!disclosure.open, "Retained preview must stay collapsed");
			equal(element(".preview-content", disclosure).textContent, preview, "Separate preview should contain the retained text exactly once");
		}
		reset([previewFrame]);
		assertRetainedPreview();
		reset([previewFrame]);
		assertRetainedPreview();
		event({ ...previewFrame, update: { content: [{ type: "text", text: "Stale live preview" }] } });
		assertRetainedPreview();
	});
	run("reset defers retained tool cards until their earlier turn is shown", () => {
		const older = { toolCallId: "hidden-retained-read", toolName: "read" };
		const tail = { toolCallId: "tail-retained-read", toolName: "read" };
		const runtimeOnly = { toolCallId: "runtime-only-read", toolName: "read" };
		const preview = "Retained provisional output\n  with indentation";
		const runtimeOutput = "Earlier result";
		const final = `${runtimeOutput} from retained history`;
		const messages: Data[] = [
			{ role: "user", timestamp: 1, content: "Earlier request" },
			{ role: "assistant", timestamp: 2, content: [{ type: "text", text: "Earlier reply" }, { type: "toolCall", id: older.toolCallId, name: older.toolName, arguments: { path: "earlier.txt" } }] },
			{ role: "toolResult", ...older, timestamp: 3, content: [{ type: "text", text: final }] },
		];
		for (let index = 0; index < 170; index++) messages.push({ role: "user", timestamp: index + 4, content: `Later request ${index}` });
		messages.push({ role: "toolResult", ...tail, timestamp: 174, content: [{ type: "text", text: "Tail result" }] });
		const runtimeEvents = [
			{ type: "tool_execution_start", ...older, args: { path: "earlier.txt" } },
			{ type: "tool_stream_update", ...older, update: { delta: preview } },
			{ type: "tool_execution_end", ...older, result: { content: [{ type: "text", text: runtimeOutput }] } },
			{ type: "tool_execution_end", ...runtimeOnly, result: { content: [{ type: "text", text: "Runtime-only result" }] } },
		];
		function reset(): void {
			window.dispatchEvent(new MessageEvent("message", { data: { type: "reset", conversationId: "hidden-tool-replay", messages, state: null, changes: [], diffGeneration: 0, inlineDiffSources: [], inflight: null, runningTools: [], presentation: { statuses: {}, widgets: {} }, subagents: [], runtimeEvents } }));
			flush();
		}
		const olderSelector = `[data-tool-call-id="${older.toolCallId}"]`;
		reset();
		equal(document.querySelector(olderSelector), null, "Reset mounted a card for a hidden turn");
		equal(element(".tool-output", card(tail.toolCallId)).textContent, "Tail result", "The visible tail lost its tool result");
		equal(element(".tool-output", card(runtimeOnly.toolCallId)).textContent, "Runtime-only result", "Runtime-only tools should not be deferred");
		reset();
		equal(document.querySelector(olderSelector), null, "Same-conversation refresh mounted a card for a hidden turn");
		element(".transcript > .earlier-btn").click();
		flush();
		element(".transcript").dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }));
		flush();
		equal(document.querySelectorAll(olderSelector).length, 1, "Show Earlier must mount exactly one historical card");
		const olderCard = element<HTMLDetailsElement>(`.transcript > .msg.assistant ${olderSelector}`);
		const reply = olderCard.closest(".msg.assistant")!;
		equal(element(".blocks > .md > p", reply).textContent, "Earlier reply", "The tool belongs to the original assistant reply");
		check(!document.querySelector(`[data-tool-call-id="${tail.toolCallId}"]`), "Earlier evidence must mount without mounting the tail");
		toolStatus(olderCard, "done", "Completed");
		equal(element(".tool-output", olderCard).textContent, final, "Retained history should supply the canonical result");
		equal(element(".tool-preview:not(.hidden) .preview-content", olderCard).textContent, preview, "The retained preview must survive exactly once");
		check(!document.querySelector(".transcript details.tool-events"), "Restored tool cards must not disclose raw event history");
		check(!document.querySelector(".transcript .notice"), "Tool replay must not create transcript notices");
	});
	run("hidden task replay projects the child without mounting its parent, even with a detached receipt", () => {
		const task = { toolCallId: "earlier-task-parent", toolName: "task" };
		const child = { id: "EarlierTaskChild", status: "running", task: "Reconstruct inline task state" };
		const messages: Data[] = [
			{ role: "user", timestamp: 1, content: "Earlier task request" },
			assistant("", [{ type: "toolCall", id: task.toolCallId, name: task.toolName, arguments: { tasks: [{ name: child.id, task: child.task }] } }]),
		];
		for (let index = 0; index < 162; index++) messages.push({ role: "user", timestamp: 10 + index, content: `Later request ${index}` });
		const runtimeEvents = [
			{ type: "tool_execution_update", ...task, pilotPlacement: { transcriptIndex: 1, receipt: 1 }, partialResult: { content: [{ type: "text", text: "Latest progress" }], details: { progress: [child] } } },
		];
		window.dispatchEvent(new MessageEvent("message", { data: { type: "reset", conversationId: "hidden-task-projection", messages, state: null, changes: [], diffGeneration: 0, inlineDiffSources: [], inflight: null, runningTools: [], presentation: { statuses: {}, widgets: {} }, subagents: [], runtimeEvents } }));
		flush();
		check(document.querySelector(`.subagent[data-agent-id="${child.id}"]`), "Hidden launch did not restore its subagent state");
		const selector = `[data-tool-call-id="${task.toolCallId}"]`;
		check(!document.querySelector(selector), "Hidden task mounted its parent at the tail");
		element(".transcript > .earlier-btn").click();
		flush();
		element(".transcript").dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }));
		flush();
		equal(document.querySelectorAll(selector).length, 1, "Earlier task parent did not mount exactly once");
		const parent = element<HTMLDetailsElement>(`.transcript > .msg.assistant ${selector}`);
		check(parent.closest(".blocks"), "Earlier task did not mount in its owning assistant message");
		toolStatus(parent, "running", "Running");
		equal(element(".tool-output .md p", parent).textContent, "Latest progress", "Earlier task lost its current progress");
	});
	run("live root and task tools keep previews and results without an event disclosure", () => {
		const task = owner();
		const call = { toolCallId: `live-tool-${++sequence}`, toolName: "sample" };
		const start = { type: "tool_execution_start", ...call, args: { id: "root input" } };
		const update = { type: "tool_execution_update", ...call, partialResult: { content: "Progress so far" } };
		const stream = { type: "tool_stream_update", ...call, update: { delta: "Uncommitted preview" } };
		const end = { type: "tool_execution_end", ...call, result: { content: "Final tool output", details: { stderr: "Final diagnostic" } } };
		const late = { ...update, partialResult: { content: "Late diagnostic" } };
		event(start);
		const root = card(call.toolCallId);
		root.open = true;
		task.raw({ ...start, args: { id: "task input" } });
		for (const frame of [update, stream, end, late]) event(frame);
		task.raw({ ...stream, update: { content: [{ type: "text", text: "Task-only preview" }] } });
		task.raw({ ...end, result: { content: "Task-only result" } });
		check(root === card(call.toolCallId) && root.open, "Settling must not replace or close the root tool card");
		equal(element(".tool-output", root).textContent, "Final tool output", "Late progress must not replace final output");
		equal(element(".tool-result-diagnostics", root).textContent, "Final diagnostic", "Final diagnostics remain available");
		equal(element(".tool-preview:not(.hidden) .preview-content", root).textContent, "Uncommitted preview", "The provisional preview remains separate");
		toolStatus(root, "done", "Completed");
		check(!root.querySelector(".tool-events"), "The root tool must not disclose raw event history");
		const nested = card(`${task.id}:${call.toolCallId}`);
		check(nested.closest(task.rows) && !task.launch.open, "The nested tool stays in the task transcript, not under the launch");
		equal(element(".tool-preview:not(.hidden) .preview-content", nested).textContent, "Task-only preview", "The task preview stays on its own card");
		equal(element(".tool-output", nested).textContent, "Task-only result", "The task result stays on its own card");
		check(!nested.querySelector(".tool-events"), "The task tool must not disclose raw event history");
	});
	run("live event batches use a time budget and keep later control messages ordered", () => {
		const dispatch = (data: Data) => window.dispatchEvent(new MessageEvent("message", { data }));
		const receipt = 9876;
		const acknowledged = (id: number) => posted.find(message => message.type === "eventBatchApplied" && message.receipt === id);
		const update = { type: "queue_update", steering: [], followUp: [] };
		const originalClock = performance.now;
		let clock = originalClock.call(performance);
		try {
			performance.now = () => clock;
			dispatch({ type: "events", receipt, events: Array.from({ length: 128 }, () => update) });
			equal(acknowledged(receipt)?.handled, 128, "Cheap events drain past the old count limit in one slice");

			performance.now = () => clock += 3;
			const tail = "Budgeted batch tail";
			const notice = "Control after the budgeted batch";
			const transcript = element(".transcript");
			dispatch({ type: "eventDiagnostics", enabled: true });
			dispatch({ type: "events", receipt: receipt + 1, scalePostedAt: Date.now(), events: [update, update, update, update, { type: "message_end", messageId: "budget-tail", message: { role: "assistant", content: tail } }] });
			dispatch({ type: "notice", text: notice });
			check(!acknowledged(receipt + 1) && !transcript.textContent?.includes(notice), "A later control message must wait behind the yielded batch");
			equal(posted.filter(message => message.receipt === receipt + 1).map(message => message.stage ?? message.type).join(","), "received", "Dispatch reports receipt before a yielded batch finishes");
			flush();
			equal(acknowledged(receipt + 1)?.handled, 5, "Acknowledge only after all events are applied");
			equal(posted.filter(message => message.receipt === receipt + 1).map(message => message.stage ?? message.type).join(","), "received,applied,eventBatchApplied", "Application is reported before the acknowledgement");
			const text = transcript.textContent ?? "";
			check(text.includes(tail) && text.indexOf(tail) < text.indexOf(notice), "Draining keeps the final batch event ahead of the control notice");
		} finally {
			performance.now = originalClock;
			dispatch({ type: "eventDiagnostics", enabled: false });
			flush();
		}
	});
	run("task replay yields between card batches and cancels abandoned renders on reset", () => {
		const calls = Array.from({ length: 12 }, (_, index) => ({ toolCallId: `replay-task-${index}`, toolName: "task" }));
		const runtimeEvents = [
			...calls.map(call => ({ type: "tool_execution_start", ...call, args: { tasks: [{ name: call.toolCallId, task: "Work" }] } })),
			...calls.map(call => ({ type: "tool_stream_update", ...call, update: { delta: `Preview of ${call.toolCallId}` } })),
			...[...calls].reverse().map(call => ({ type: "tool_execution_end", ...call, result: { content: [{ type: "text", text: `Result of ${call.toolCallId}` }] } })),
		];
		function reset(conversationId: string): void {
			window.dispatchEvent(new MessageEvent("message", { data: { type: "reset", conversationId, messages: [], state: null, changes: [], diffGeneration: 0, inlineDiffSources: [], inflight: null, runningTools: [], presentation: { statuses: {}, widgets: {} }, subagents: [], runtimeEvents } }));
		}
		const renderedCards = () => Array.from(document.querySelectorAll<HTMLDetailsElement>(".transcript .tool-task[data-tool-call-id]"));
		const transcript = element<HTMLElement>(".transcript");
		const previousMinHeight = transcript.style.minHeight;
		// Replay scheduling is independent of eviction; keep all twelve cards in this fixture's window.
		transcript.style.minHeight = "1600px";
		try {
			reset("abandoned-task-replay");
			advanceFrame();
			advanceFrame();
			const mounted = renderedCards();
			const painted = mounted.filter(tool => tool.dataset.status === "done");
			check(painted.length > 0 && painted.length < mounted.length, "One frame must paint some task cards and leave others pending");
			equal(painted.map(tool => tool.dataset.toolCallId).join(","), calls.slice(0, painted.length).map(call => call.toolCallId).join(","), "Task evidence paints in receipt order");
			const abandoned = mounted.find(tool => tool.dataset.status !== "done")!;
			const status = abandoned.dataset.status;
			reset("continued-task-replay");
			check(!abandoned.isConnected, "Conversation replacement must evict pending task DOM");
			flush();
			equal(abandoned.dataset.status, status, "Queued work must not paint the evicted card after reset");
			equal(renderedCards().map(tool => tool.dataset.toolCallId).join(","), calls.map(call => call.toolCallId).join(","), "Replacement task cards preserve receipt order");
			check(card(abandoned.dataset.toolCallId!) !== abandoned, "A different conversation must not adopt the old card");
			for (const { toolCallId } of calls) {
				const task = card(toolCallId);
				equal(task.dataset.status, "done", "The final status supersedes queued intermediate states");
				equal(element(".task-name-pill", task).textContent, `Task: ${toolCallId}`, "Task input evidence survived replay");
				equal(element(".tool-preview:not(.hidden) .preview-content", task).textContent, `Preview of ${toolCallId}`, "The retained preview survived replay");
				equal(element(".tool-output .md > p", task).textContent, `Result of ${toolCallId}`, "Final task output survived replay");
			}
		} finally {
			transcript.style.minHeight = previousMinHeight;
		}
	});
	run("snapshot replay yields before consuming newer live events", () => {
		const call = { toolCallId: "yielding-task", toolName: "task" };
		const snapshot = {
			type: "reset", conversationId: "yielding-snapshot", messages: Array.from({ length: 256 }, (_, index) => ({ role: "user", timestamp: 9001 + index, content: `Retained request ${index}` })),
			state: null, changes: [], diffGeneration: 0, inlineDiffSources: [], inflight: null, runningTools: [], presentation: { statuses: {}, widgets: {} }, subagents: [],
			runtimeEvents: [{ type: "tool_execution_start", ...call, args: { tasks: [{ name: "Yielding", task: "Work" }] } }],
		};
		const dispatch = (data: Data) => window.dispatchEvent(new MessageEvent("message", { data }));
		dispatch(snapshot);
		dispatch({ type: "event", ev: { type: "tool_execution_end", ...call, result: { content: [{ type: "text", text: "Live completion after snapshot" }] } } });
		dispatch({ type: "notice", text: "Notice after live completion", level: "info" });
		check(!document.querySelector(`[data-tool-call-id="${call.toolCallId}"]`), "Snapshot and live frame both ran before yielding");
		check(!document.querySelector(".transcript")?.textContent?.includes("Notice after live completion"), "A newer message overtook partial snapshot replay");
		flush();
		const tool = card(call.toolCallId);
		equal(tool.dataset.status, "done", "Retained start must not overtake the live completion");
		equal(element(".tool-output .md > p", tool).textContent, "Live completion after snapshot", "Completion must survive the restore boundary");
		check(tool.compareDocumentPosition(element(".transcript .notice")) & Node.DOCUMENT_POSITION_FOLLOWING, "Later notice did not preserve wire order");
	});
	run("find excludes raw unknown evidence on earlier pages", async () => {
		const query = "HIDDEN-UNKNOWN-EVIDENCE-EXACT";
		const messages: Data[] = [{ role: "user", timestamp: 1, content: "Earlier request" }, { role: "assistant", timestamp: 2, content: { type: "future", payload: query } }];
		for (let index = 0; index < 170; index++) messages.push({ role: "user", timestamp: index + 3, content: `Later request ${index}` });
		window.dispatchEvent(new MessageEvent("message", { data: { type: "reset", conversationId: "hidden-evidence-new-conversation", messages, state: null, changes: [], diffGeneration: 0, inlineDiffSources: [], inflight: null, runningTools: [], presentation: { statuses: {}, widgets: {} }, subagents: [], runtimeEvents: [] } }));
		flush();
		const search = element<VscodeTextfield>(".find-input");
		window.getSelection()?.removeAllRanges();
		search.value = query;
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
		await updated();
		check(element('.find-bar vscode-button[title="Render earlier messages so their matches can be shown"]').classList.contains("hidden"), "Raw payload must not offer an earlier match");
		check(!document.querySelector("mark.find-hit"), "Raw payload must not be highlighted");
	});
	run("task launch keeps only briefs not available in its owned child disclosures", () => {
		const call = { toolCallId: "task-brief-ownership", toolName: "task" };
		const owned = { id: "TaskBriefOwned", status: "running", agent: "task", assignment: "Verify the first tenant." };
		const missing = { id: "TaskBriefMissing", assignment: "Verify the second tenant." };
		event({ type: "tool_execution_start", ...call, args: { tasks: [{ name: owned.id, task: owned.assignment }, { name: missing.id, task: missing.assignment }] } });
		const launch = card(call.toolCallId);
		const briefs = () => [...launch.querySelectorAll(".task-brief-text")].map(node => node.textContent);
		event({ type: "subagent_progress", payload: { progress: { ...owned, ...missing }, parentToolCallId: "other-launch" } });
		equal(briefs().join("|"), `${owned.assignment}|${missing.assignment}`, "Unrelated child's assignment cannot replace the launch brief");
		event({ type: "subagent_progress", payload: { progress: owned, parentToolCallId: call.toolCallId } });
		equal(briefs().join("|"), missing.assignment, "The owned child supplies only its own brief");
		check(launch.querySelector(`.tool-agent-link[data-agent-target="${owned.id}"]`), "Launch must still point to the child brief");
	});
	run("visible owned assignment replaces its task start without losing diagnostics or launch navigation", () => {
		const call = { toolCallId: "canonical-assignment", toolName: "task" };
		const owned = owner();
		const assignment = "Verify the connection labels.";
		event({ type: "tool_execution_start", ...call, args: { name: owned.id, task: assignment } });
		event({ type: "subagent_progress", payload: { parentToolCallId: call.toolCallId, detached: false, progress: { id: owned.id, status: "running", assignment, description: "Check the labels" } } });
		owned.launch.open = true;
		check(element(".sa-task", owned.launch).checkVisibility(), "Keep the assignment fallback before its actual prompt arrives");
		const launch = card(call.toolCallId);
		launch.open = true;
		const launchLink = element<HTMLElement>(".tool-agent-link", launch);
		const message = { role: "user", timestamp: ++sequence, content: [{ type: "text", text: `Complete assignment thoroughly:\n\n${assignment}` }] };
		owned.raw({ type: "message_start", message });
		owned.raw({ type: "message_end", message });
		check(!owned.launch.checkVisibility(), "Matching prompt must replace the duplicate start row");
		const prompt = element<HTMLElement>(owned.rows);
		check(element(".msg.user .bubble", prompt).checkVisibility(), "Canonical owned user bubble is visible");
		equal(document.querySelectorAll(owned.rows).length, 1, "Start and end receipts produce one prompt");
		launchLink.click();
		equal(document.activeElement, prompt, "Launch link must focus the visible assignment");
		check(!launch.querySelector(".task-brief-text"), "Launch card must not restore its own duplicate brief");
		owned.raw({ type: "goal_updated", goal: { id: "distinct-goal", objective: "Inspect stale labels", status: "active" } });
		check(owned.launch.checkVisibility() && owned.launch.open && element(".sa-goal", owned.launch).checkVisibility(), "Distinct diagnostics restore the same disclosure and preserve its open state");
		check(!element(".sa-task", owned.launch).checkVisibility() && element(".sa-desc", owned.launch).textContent === "Task details", "Diagnostics do not repeat the prompt or its description");
		owned.raw({ type: "goal_updated", goal: null });
		check(!owned.launch.checkVisibility(), "Clearing diagnostics leaves only the canonical prompt");
		event({ type: "subagent_lifecycle", payload: { id: owned.id, status: "completed", result: { structuredOutput: { data: { finding: "Label verified" } } } } });
		check(!owned.launch.checkVisibility(), "Hidden raw evidence does not make a duplicate start visible");
		configureEvidence({ task: { showRawResultEvidence: true } });
		check(element(".sa-result-evidence", owned.launch).checkVisibility(), "Opting into raw evidence restores access to it");
		configureEvidence();
		check(!owned.launch.checkVisibility(), "Disabling raw evidence restores the prompt-only view");
		event({ type: "subagent_progress", payload: { parentAgentId: "ExplicitParent", parentToolCallId: "nested-launch", progress: { id: owned.id, status: "completed", assignment } } });
		check(element(".sa-ancestry", owned.launch).checkVisibility(), "Explicit parent evidence keeps task details visible on its own");
		equal(element(".sa-ancestry", owned.launch).textContent, "Parent agent: ExplicitParent · Launch call: nested-launch", "Retain the supplied nested launch relationship");
	});
	run("detached running task keeps compact details after its assignment and launch settle", async () => {
		const id = "DetachedAssignment";
		const assignment = "Verify the detached worker retains its place.";
		const call = { toolCallId: "detached-assignment", toolName: "task" };
		const selector = `.transcript > .subagent[data-agent-id="${id}"]`;
		const progress = { id, status: "running", assignment, description: "Keep this compact", durationMs: 0 };
		event({ type: "tool_execution_start", ...call, args: { name: id, task: assignment } });
		event({ type: "subagent_lifecycle", payload: { id, status: "started", agent: "task", parentToolCallId: call.toolCallId, detached: true } });
		event({ type: "subagent_progress", payload: { progress } });
		const start = element<HTMLDetailsElement>(selector);
		const message = { role: "user", content: assignment };
		event({ type: "subagent_event", payload: { id, event: { type: "message_end", messageId: "detached-prompt", message } } });
		const prompt = element(`.transcript > .sa-entry[data-agent-id="${id}"]`);
		check(start.checkVisibility() && !start.open, "The assignment must leave the running details visible and collapsed");
		event({ type: "tool_execution_end", ...call, result: { content: "Started background task", details: { progress: [progress], async: { jobId: id, type: "task", state: "running" } } } });
		equal(element(selector), start, "Finishing the launch call must keep the original child disclosure");
		check(start.compareDocumentPosition(prompt) & Node.DOCUMENT_POSITION_FOLLOWING, "Task details must stay before the assignment");
		check(start.checkVisibility() && !start.open, "Finishing the launch call must not hide or expand the running details");
		toolStatus(start, "running", "Running");
		equal(element(".sa-desc", start).textContent, "Task details", "The running summary must not repeat the description");
		const duration = element(".tool-duration", start);
		check(!duration.checkVisibility(), "A launch does not supply a measured child duration");
		event({ type: "subagent_progress", payload: { progress: { ...progress, durationMs: 2_000 } } });
		equal(duration.textContent, "2s", "Reported elapsed progress updates the inline duration");
		check(duration.checkVisibility() && !start.open, "The elapsed slot is visible without opening the disclosure");
		element(":scope > summary", start).click();
		check(start.open && element(".sa-ancestry", start).checkVisibility(), "The compact row still opens to the received launch relationship");
		check(!element(".sa-task", start).checkVisibility() && !card(call.toolCallId).querySelector(".task-brief-text"), "Only the owned prompt shows the assignment");
		check([...document.querySelectorAll(".active-task-name")].some(name => name.textContent === id), "The running child appears among background tasks before completion");
		event({ type: "subagent_lifecycle", payload: { id, status: "completed" } });
		check(!start.checkVisibility() && prompt.checkVisibility(), "Terminal status suppresses the duplicate details without removing the assignment");
		const receipt = card(call.toolCallId);
		receipt.open = true;
		receipt.dispatchEvent(new Event("toggle"));
		flush();
		function historicalReceipt(): HTMLElement {
			const link = element(`.tool-agent-link[data-agent-target="${id}"]`, receipt);
			const childStatus = "At launch: status: running";
			check(link.checkVisibility() && link.textContent?.includes(childStatus), `The receipt must visibly retain the child's historical status; got ${JSON.stringify(link.textContent)} (visible: ${link.checkVisibility()})`);
			const rows = [...receipt.querySelectorAll<HTMLElement>(".tool-presentation li")].filter(row => row.checkVisibility());
			const job = rows.find(row => row.textContent?.includes(`jobId: ${id}`));
			const jobState = `At launch: jobId: ${id} · type: task · state: running`;
			check(job?.textContent?.includes(jobState), `The receipt must visibly retain the background job's historical state; got ${JSON.stringify(rows.map(row => row.textContent))}`);
			const labeledRows = rows.map(row => row.textContent ?? "").join("\n");
			const otherText = `${receipt.innerText}\n${labeledRows}`.split(childStatus).join("").split(jobState).join("");
			check(!/\b(?:status|state): running\b/i.test(otherText), `The expanded receipt must not present the completed child or job as currently running: ${JSON.stringify(otherText)}`);
			return link;
		}
		historicalReceipt();
		event({ type: "subagent_progress", payload: { progress } });
		check(!start.checkVisibility(), "Late running progress must not restore terminal assignment-only details");
		for (const key of ["Enter", "Space"] as const) {
			const link = historicalReceipt();
			await updated();
			let clicks = 0;
			link.addEventListener("click", () => clicks++);
			link.focus({ preventScroll: true });
			equal(document.activeElement, link, `${key} activation starts on the retained child link`);
			await browserStep(key);
			equal(clicks, 1, `${key} produces exactly one link activation`);
			equal(document.activeElement, prompt, `${key} navigates to the owned assignment`);
		}
		check(![...document.querySelectorAll(".active-task-name")].some(name => name.textContent === id), "Late progress must not put a settled child back among active tasks");
	});
	run("only a visible initial owned prompt can replace the assignment fallback", () => {
		const owned = owner();
		const assignment = "Review retry behavior.";
		event({ type: "subagent_progress", payload: { progress: { id: owned.id, status: "running", assignment } } });
		owned.raw({ type: "message_end", messageId: "hidden-prompt", message: { role: "user", display: false, content: assignment } });
		check(owned.launch.checkVisibility(), "A hidden prompt cannot replace the fallback");
		owned.raw({ type: "message_end", messageId: "distinct-prompt", message: { role: "user", content: "Review retry behavior. Report any errors." } });
		owned.raw({ type: "message_end", messageId: "later-prompt", message: { role: "user", content: assignment } });
		check(owned.launch.checkVisibility(), "An unrelated initial prompt or later exact match cannot replace the fallback");
	});
	run("open Find keeps one assignment match through progress and prompt arrival without a launch card", async () => {
		const owned = owner();
		const assignment = "Locate the undispatched retry guard.";
		const progress = { id: owned.id, status: "running", assignment, description: "Inspect retries" };
		event({ type: "subagent_progress", payload: { detached: true, progress } });
		owned.raw({ type: "message_end", messageId: "hidden-history", message: { role: "user", display: false, content: "Unrelated hidden prompt" } });
		owned.raw({ type: "message_end", messageId: "steering-history", message: { role: "user", content: "Keep this concise", parentIrc: { from: "Parent", body: "Keep this concise" } } });
		check(element(`${owned.rows} .parent-steering-card`).checkVisibility(), "Parent steering stays visible in its own card");
		owned.launch.open = true;
		const fallback = element(".sa-task", owned.launch);
		check(fallback.checkVisibility() && fallback.textContent === assignment, "The fallback is visible before Find opens");
		const search = element<VscodeTextfield>(".find-input");
		window.getSelection()?.removeAllRanges();
		search.value = assignment;
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
		await settle();
		equal(element(".find-status").textContent, "1/1", "Find indexes the visible fallback once");
		check(element(".sa-task mark.current", owned.launch).checkVisibility(), "Find reveals the assignment fallback");
		event({ type: "subagent_progress", payload: { progress: { ...progress, toolCount: 1 } } });
		equal(fallback.textContent, assignment, "Unchanged progress must not duplicate marked assignment text");
		owned.raw({ type: "message_end", messageId: "canonical-unbound", message: { role: "user", content: assignment } });
		await settle();
		check(owned.launch.checkVisibility() && !fallback.checkVisibility(), "The first visible owned prompt replaces only the assignment text for a running detached task");
		const ancestry = element(".sa-ancestry", owned.launch);
		check(ancestry.checkVisibility() && ancestry.textContent === "Parent relationship unavailable", "Missing relationship evidence does not leave an empty disclosure");
		equal(element(".find-status").textContent, "1/1", "Only the canonical assignment is searchable");
		check(element(`${owned.rows} .msg.user mark.current`).checkVisibility(), "Open Find follows the match to its bubble without a launch card");
		element<VscodeButton>('.find-bar vscode-button[aria-label="Close find"]').click();
		search.value = "";
	});
	run("find opens earlier failed peer messages with evidence disabled", async () => {
		const query = "Check the earlier peer send";
		const toolCallId = "hidden-peer-send";
		const messages: Data[] = [
			{ role: "user", timestamp: 1, content: "Earlier request" },
			{ role: "assistant", timestamp: 2, content: [{ type: "toolCall", id: toolCallId, name: "write", arguments: { path: "agent://Unavailable", content: query } }] },
			{ role: "toolResult", timestamp: 3, toolCallId, toolName: "write", content: [{ type: "text", text: "Recipient was unavailable" }], isError: true },
		];
		for (let index = 0; index < 170; index++) messages.push({ role: "user", timestamp: index + 4, content: `Later request ${index}` });
		window.dispatchEvent(new MessageEvent("message", { data: { type: "reset", conversationId: "hidden-peer-send-conversation", messages, state: null, changes: [], diffGeneration: 0, inlineDiffSources: [], inflight: null, runningTools: [], presentation: { statuses: {}, widgets: {} }, subagents: [], runtimeEvents: [] } })); flush();
		check(!document.querySelector(`[data-tool-call-id="${toolCallId}"]`), "Earlier peer card must start unmounted");
		const search = element<VscodeTextfield>(".find-input"); window.getSelection()?.removeAllRanges(); search.value = query;
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
		await settle();
		const load = element<VscodeButton>('.find-bar vscode-button[title="Render earlier messages so their matches can be shown"]');
		check(!load.classList.contains("hidden"), "Earlier peer content missing from Find");
		load.click(); flush();
		await settle();
		const current = card(toolCallId);
		check(current.open, "Find did not expand the owning card");
		equal(element(".tool-message-body mark.current", current).textContent, query, "Find must reveal the attempted message");
		equal(element(".tool-message-status", current).textContent, "Delivery failed", "Failed attempt must not read as delivered");
	});
	run("same-conversation root restart replaces in-flight content and clears stale activity", () => {
		const conversationId = `restart-snapshot-${++sequence}`;
		const messageId = `${conversationId}-live`;
		const tool = { toolCallId: `${messageId}-pending`, toolName: "edit", args: { path: "draft.ts" } };
		const history = assistant("Settled history");
		const queuedThinking = "Planning the abandoned attempt.\nObsolete work";
		const prefix = assistant("", [{ type: "text", text: "Starting obsolete output" }, { type: "thinking", thinking: queuedThinking, summary: true }, { type: "toolCall", id: tool.toolCallId, name: tool.toolName, arguments: tool.args }]);
		const base = { conversationId, messages: [history], state: { model: { provider: "test", id: "test" }, thinkingLevel: "medium", isStreaming: true }, changes: [], diffGeneration: 0, inlineDiffSources: [], presentation: { statuses: {}, widgets: {} }, subagents: [] };
		function snapshot(message: Data, runningTools: Data[] = [], init = false): void {
			const shared = { ...base, inflight: { messageId, message }, runningTools };
			const data = init ? { ...shared, type: "init", meta: { id: conversationId, cwd: "/project", title: "Snapshot restart", status: "working", pid: 1, socket: "", createdAt: 0, updatedAt: 0, changedFiles: 0 }, commands: [], pendingUi: [], connected: true, home: "/home/test", queue: { tasks: [{ id: "queued-root", title: "Queued root work", status: "running", startedAt: 0 }], autoRun: true } } : { ...shared, type: "reset" };
			window.dispatchEvent(new MessageEvent("message", { data }));
			flush();
		}
		const working = ".transcript-activity .pilot-spinner > span:last-child";
		const task = ".active-task-activity";
		const preview = { type: "tool_stream_update", ...tool, update: { generation: 1, streaming: true, files: [{ path: "draft.ts", diff: "+1|Obsolete proposal" }] } };
		snapshot(prefix, [{ ...tool, previewOnly: true, preview }], true);
		equal(element(".tool-preview .dl.add .tx", card(tool.toolCallId)).textContent, "Obsolete proposal", "Initial snapshot restored the edit preview");
		const rows = ".transcript > .msg.assistant:has(> .blocks)";
		const [settled, live] = document.querySelectorAll(rows);
		check(settled && live, "Expected settled and in-flight assistant rows");
		check(document.querySelectorAll(working).length === 1 && element(working).checkVisibility(), "The restored snapshot must have one visible Working label");
		equal(element(working).textContent, "Obsolete work...", "The restored snapshot must show only its last Working summary line");
		equal(element(task).textContent, queuedThinking, "The queued task must retain its full thinking, independent of Working");
		const restarted = { ...prefix, pilotStreamAttempt: 1, content: [{ type: "text", text: "Starting" }] };
		snapshot(restarted);
		check(document.querySelectorAll(rows)[0] === settled && document.querySelectorAll(rows)[1] === live, "Same-conversation refresh replaced existing rows");
		equal(element(":scope > .blocks > .md > p", live).textContent, "Starting", "Refresh retained the abandoned prefix");
		check(!document.querySelector(`[data-tool-call-id="${tool.toolCallId}"]`), "Refresh retained a preview-only running tool");
		equal(element(working).textContent, "Working...", "Refresh kept the old working summary");
		equal(element(task).textContent, "Working…", "Refresh kept the old queued root thinking");

		const current = { ...restarted, content: [...restarted.content, { type: "thinking", thinking: "New work", summary: true }] };
		event({ type: "message_update", messageId, message: current });
		snapshot(prefix);
		equal(element(working).textContent, "New work...", "A stale same-conversation snapshot regressed working activity");
		equal(element(task).textContent, "New work", "A stale same-conversation snapshot regressed queued root activity");
		event({ type: "message_update", messageId, message: { ...restarted, pilotStreamAttempt: 2, content: [] }, assistantMessageEvent: { type: "start" } });
		equal(element(working).textContent, "Working...", "A live restart kept the previous attempt's working summary");
		equal(element(task).textContent, "Working…", "A live restart kept the previous attempt's queued thinking");
		event({ type: "session_settled" });
	});
	run("pinned strip recovers owned live task progress until authoritative evidence supersedes it", () => {
		const conversationId = `pinned-fallback-${++sequence}`;
		const meta = { id: conversationId, cwd: "/project", title: "Background task", status: "working", pid: 1, socket: "", createdAt: 0, updatedAt: 0, changedFiles: 0 };
		const snapshot = { type: "init", conversationId, messages: [], state: null, changes: [], diffGeneration: 0, inlineDiffSources: [], inflight: null, runningTools: [], presentation: { statuses: {}, widgets: {} }, subagents: [], meta, commands: [], pendingUi: [], connected: true, home: "/home/test" };
		const send = (data: Data): void => { window.dispatchEvent(new MessageEvent("message", { data })); flush(); };
		const id = "FallbackWorker";
		const call = { toolCallId: `${conversationId}-task`, toolName: "task" };
		const task = { id, agent: "task", task: "Review the change" };
		const result = (status: string, stage?: string, jobId = "owned-job", durationMs?: number) => ({ details: { async: { jobId, state: "running" }, progress: [{ ...task, status, stage, durationMs }] } });
		const update = (stage: string, jobId?: string, durationMs?: number) => ({ type: "tool_execution_update", ...call, partialResult: result("running", stage, jobId, durationMs) });
		send(snapshot);
		const bar = element<HTMLDetailsElement>(".active-tasks");
		event({ type: "tool_execution_end", ...call, result: result("pending") });
		event(update("Wrong job", "other-job"));
		event({ ...update("Wrong owner"), toolCallId: `${call.toolCallId}-other` });
		event({ type: "subagent_event", payload: { id, event: { type: "agent_start" } } });
		check(bar.hidden, "Pending work, another tool's progress or a bare child event opened the strip");

		event(update("Reviewing"));
		check(!bar.hidden, "Live owned progress did not show the strip without native lifecycle/progress");
		equal(element(".active-task-count", bar).textContent, "1 running", "Fallback did not add exactly one running child");
		const row = element(".active-task-list > li", bar);
		equal(element(".active-task-name", row).textContent, id, "Fallback did not retain the child name");
		equal(element(".active-task-brief", row).textContent, task.task, "Fallback did not retain its own task prompt");
		equal(element(".active-task-activity", row).textContent, "Reviewing", "Fallback lost the reported stage");
		const elapsed = element(".active-task-elapsed", row);
		equal(elapsed.textContent, "—", "Fallback invented a total with no reported duration");
		event(update("Reviewing", undefined, 0));
		equal(elapsed.textContent, "—", "An initialized zero was treated as measured duration");
		event({ type: "subagent_event", payload: { id, event: { type: "message_update", messageId: "fallback-thinking", message: assistant("", [{ type: "thinking", thinking: "Checking the changes" }]) } } });
		event(update("Reporting", undefined, 4_000));
		equal(element(".active-task-list > li", bar), row, "Repeated task updates replaced the pinned row");
		equal(element(".active-task-activity", row).textContent, "Checking the changes", "Task progress erased native activity");
		check(elapsed.textContent !== "—", "Fallback ignored a positive reported duration");

		event({ type: "message_end", messageId: "fallback-delivery", message: { role: "custom", customType: "async-result", display: false, details: { jobs: [{ type: "task", jobId: "owned-job", agentId: id, status: "completed" }] } } });
		check(bar.hidden && !row.isConnected, "Terminal delivery left a fallback-only row pinned");
		event(update("Late progress"));
		check(bar.hidden, "Tool progress reopened the delivered child");

		event({ type: "subagent_lifecycle", payload: { id, status: "started", parentToolCallId: call.toolCallId } });
		check(!bar.hidden, "A new native start did not reopen the child");
		event({ type: "subagent_progress", payload: { progress: { ...task, status: "running", stage: "Native stage" } } });
		event(update("Older tool stage"));
		equal(element(".active-task-activity", bar).textContent, "Native stage", "Tool progress took precedence over native progress");
		event({ type: "subagent_progress", payload: { id, registryInactive: true } });
		event(update("Stale after registry removal"));
		check(bar.hidden, "Tool progress reopened a registry-inactive child");

		const recovery = (childId: string) => ({ type: "tool_execution_update", toolCallId: `${conversationId}-recovered`, toolName: "task", partialResult: { details: { progress: [{ ...task, id: childId, status: "running" }] } } });
		event(recovery("ReconnectWorker"));
		check(!bar.hidden, "Live progress did not establish the second fallback row");
		send({ type: "connection", connected: false });
		check(bar.hidden, "An inferred row stayed visible during connection loss");
		send({ ...snapshot, runtimeEvents: [recovery("ReplayOnlyWorker")] });
		check(bar.hidden, "A fallback row survived reconnect on replay-only evidence");
	});
	run("detached tool cards keep their first receipt among root and child rows on reconnect", () => {
		const conversationId = `detached-order-${++sequence}`;
		const placement = (transcriptIndex: number, receipt: number) => ({ transcriptIndex, receipt });
		const detached = { toolCallId: `${conversationId}-detached`, toolName: "sample", pilotPlacement: placement(2, 3) };
		const updated = { toolCallId: `${conversationId}-update`, toolName: "sample", pilotPlacement: placement(3, 5) };
		const started = { toolCallId: `${conversationId}-start`, toolName: "sample", pilotPlacement: placement(3, 7) };
		const attached = { toolCallId: `${conversationId}-attached`, toolName: "sample" };
		const call = (tool: typeof attached) => ({ type: "toolCall", id: tool.toolCallId, name: tool.toolName, arguments: {} });
		const first = { ...assistant("Root before tools"), messageId: `${conversationId}-first`, pilotPlacement: placement(1, 1) };
		const last = { ...assistant("", [{ type: "text", text: "Root after preview" }, call(detached), call(attached)]), messageId: `${conversationId}-last`, pilotPlacement: placement(2, 4) };
		const childId = "DetachedOrderWorker";
		const child = (id: string, text: string, transcriptIndex: number, receipt: number) => ({ id: `message:assistant:${id}`, kind: "message", done: true, message: assistant(text), placement: placement(transcriptIndex, receipt) });
		const firstChild = child("early", "Child before preview", 2, 2);
		const lastChild = child("late", "Child after missed update", 3, 6);
		const ownerFrame = (...entries: Array<typeof firstChild>) => ({ type: "subagent_progress", payload: { id: childId, transcriptIndex: 2, transcript: { raw: true, entries } } });
		const rootUser = { role: "user", messageId: `${conversationId}-user`, content: "Order these tools" };
		const meta = { id: conversationId, cwd: "/project", title: "Detached order", status: "working", pid: 1, socket: "", createdAt: 0, updatedAt: 0, changedFiles: 0 };
		const snapshot = { type: "init", conversationId, messages: [rootUser, first], state: null, changes: [], diffGeneration: 0, inlineDiffSources: [], inflight: null, runningTools: [], presentation: { statuses: {}, widgets: {} }, subagents: [ownerFrame(firstChild)], meta, commands: [], pendingUi: [], connected: true, home: "/home/test" };
		const dispatch = (data: Data): void => { window.dispatchEvent(new MessageEvent("message", { data })); flush(); };
		dispatch(snapshot);
		event({ type: "tool_stream_update", ...detached, update: { delta: "First preview" } });
		const original = card(detached.toolCallId);
		original.open = true;
		event({ type: "message_end", messageId: last.messageId, message: last });
		event({ type: "tool_execution_start", ...attached, args: {} });
		event(ownerFrame(lastChild));
		const lastChildRow = () => element(`.transcript > [data-agent-id="${childId}"][data-entry-id="${lastChild.id}"]`);
		const originalChild = lastChildRow();
		const resumed = { ...snapshot, messages: [rootUser, first, last], subagents: [ownerFrame(firstChild, lastChild)],
			runningTools: [{ ...updated, args: {}, partialResult: { content: "Update without a start" } }, { ...started, args: {} }],
			runtimeEvents: [
				{ type: "tool_execution_start", ...attached, args: {} },
				{ type: "tool_execution_start", ...detached, args: {} },
				{ type: "tool_execution_update", ...updated, partialResult: { content: "Update without a start" } },
				{ type: "tool_execution_start", ...started, args: {} },
				// Coalescing moved the later preview to the end of retained preview history.
				{ type: "tool_stream_update", ...detached, update: { delta: "Later preview" } },
				{ type: "tool_execution_end", ...detached, result: { content: "Detached terminal evidence" } },
			],
		};
		function assertOrder(): void {
			const root = (text: string) => [...document.querySelectorAll(".transcript > .msg.assistant > .blocks")]
				.find(blocks => blocks.querySelector(".md p")?.textContent === text)?.parentElement;
			const lastRoot = root("Root after preview");
			const rows = [root("Root before tools"), element(`.transcript > [data-agent-id="${childId}"][data-entry-id="${firstChild.id}"]`),
				card(detached.toolCallId).closest(".msg.assistant"), lastRoot, card(updated.toolCallId).closest(".msg.assistant"),
				lastChildRow(), card(started.toolCallId).closest(".msg.assistant")];
			for (let index = 1; index < rows.length; index++) {
				const earlier = rows[index - 1];
				const later = rows[index];
				check(earlier && later && (earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING), `Mixed transcript order broke between rows ${index - 1} and ${index}`);
			}
			equal(card(attached.toolCallId).closest(".msg.assistant"), lastRoot, "The attached call must stay in its assistant message");
			equal(document.querySelectorAll(`[data-tool-call-id="${detached.toolCallId}"]`).length, 1, "The detached call must not gain another copy");
			equal(element(".tool-output", card(detached.toolCallId)).textContent, "Detached terminal evidence", "Detached terminal result survives ordinary runtime replay");
		}
		dispatch(resumed);
		assertOrder();
		check(card(detached.toolCallId) === original && original.open && lastChildRow() === originalChild, "Reconnect replaced existing rows or closed an open tool");
		dispatch({ ...resumed, conversationId: `${conversationId}-cold` });
		assertOrder();
		check(card(detached.toolCallId) !== original, "Cold replay reused the previously mounted tool");
	});
	run("reconnecting to a retry preserves previews backed by missed executions", () => {
		const conversationId = `missed-execution-${++sequence}`;
		const messageId = `${conversationId}-live`;
		const call = (name: string) => ({ toolCallId: `${messageId}-${name}`, toolName: "sample", args: { name } });
		const running = call("running");
		const retained = call("retained");
		const canonical = call("canonical");
		const abandoned = call("abandoned");
		const calls = [running, retained, canonical, abandoned];
		const messages = Array.from({ length: 70 }, (_, index) => ({ role: "user", timestamp: index + 1, content: `Prior request ${index}` }));
		const meta = { id: conversationId, cwd: "/project", title: "Reconnect retry", status: "working", pid: 1, socket: "", createdAt: 0, updatedAt: 0, changedFiles: 0 };
		const snapshot = { type: "init", conversationId, messages, state: null, changes: [], diffGeneration: 0, inlineDiffSources: [], inflight: null, runningTools: [], presentation: { statuses: {}, widgets: {} }, subagents: [], meta, commands: [], pendingUi: [], connected: true, home: "/home/test" };
		const dispatch = (data: Data): void => { window.dispatchEvent(new MessageEvent("message", { data })); };
		dispatch(snapshot);
		flush();
		const prefix = assistant("", [{ type: "text", text: "Abandoned output" }, ...calls.map(tool => ({ type: "toolCall", id: tool.toolCallId, name: tool.toolName, arguments: tool.args }))]);
		event({ type: "message_update", messageId, message: prefix });
		const originals = calls.map(tool => {
			event({ type: "tool_stream_update", ...tool, update: { delta: `Preview for ${tool.args.name}` } });
			const original = card(tool.toolCallId);
			original.open = true;
			original.dispatchEvent(new Event("toggle"));
			return original;
		});
		dispatch({ type: "connection", connected: false });
		const retry = { ...prefix, messageId, pilotStreamAttempt: 1, content: [{ type: "text", text: "Retry output" }] };
		dispatch({ ...snapshot, messages: [...messages, retry, { role: "toolResult", ...canonical, content: "Canonical result" }],
			runningTools: [running], runtimeEvents: [{ type: "tool_execution_end", ...retained, result: { content: "Retained result" } }] });
		const notice = "After reconnect snapshot";
		dispatch({ type: "notice", text: notice, level: "info" });
		check(!element(".transcript").textContent?.includes(notice), "Newer work overtook the sliced reconnect snapshot");
		flush();
		for (const [index, tool] of [running, retained, canonical].entries()) {
			const current = card(tool.toolCallId);
			equal(current, originals[index], `Reconnect replaced the ${tool.args.name} tool card`);
			check(current.open, "Reconnect closed an open card");
			equal(element(".tool-preview:not(.hidden) .preview-content", current).textContent, `Preview for ${tool.args.name}`, "Reconnect discarded its previous preview");
		}
		check(!originals[3].isConnected && !document.querySelector(`[data-tool-call-id="${abandoned.toolCallId}"]`), "Reconnect failed to retract the unexecuted tool");
		toolStatus(originals[0], "running", "Running");
		equal(element(".tool-output", originals[1]).textContent, "Retained result", "Reconnect lost the retained terminal receipt");
		equal(element(".tool-output", originals[2]).textContent, "Canonical result", "Reconnect lost the canonical terminal receipt");
		check(element(".transcript").textContent?.includes(notice), "Queued work did not run after reconnect");
	});
	run("child restart retracts only that child's unexecuted tool previews", () => {
		const child = owner();
		const sibling = owner();
		const messageId = `child-restart-${++sequence}`;
		const inline = `${messageId}-inline`;
		const abandoned = `${messageId}-abandoned`;
		const executed = `${messageId}-executed`;
		const row = (id: string) => `${child.rows}[data-entry-id="tool:${id}"]`;
		const prefix = assistant("", [
			{ type: "text", text: "Checking the discarded draft" },
			{ type: "toolCall", id: inline, name: "edit", arguments: { path: "draft.ts" } },
		]);
		const preview = { type: "tool_stream_update", toolCallId: abandoned, toolName: "edit", pilotPreviewStream: { messageId, attempt: 0 }, update: { generation: 1, streaming: true, files: [{ path: "draft.ts", diff: "+1|Abandoned preview" }] } };
		child.raw({ type: "message_update", messageId, message: prefix });
		child.raw(preview);
		sibling.raw(preview);
		child.raw({ type: "tool_execution_start", toolCallId: executed, toolName: "read", args: { path: "evidence.ts" } });
		const output = element(`${child.rows}[data-entry-id="message:assistant:${messageId}"]`);
		const actualTool = element(row(executed));
		element(row(inline));
		element(row(abandoned));
		child.raw({ type: "message_update", messageId, message: { ...prefix, content: [{ type: "text", text: "Checking" }], pilotStreamAttempt: 1 } });
		equal(element(".blocks > .md > p", output).textContent, "Checking", "Restart replaces the child prefix in place");
		check(!document.querySelector(row(inline)) && !document.querySelector(row(abandoned)), "Abandoned child previews remained visible");
		check(actualTool.isConnected, "Restart retracted real child execution");
		element(`${sibling.rows}[data-entry-id="tool:${abandoned}"]`);
	});
	run("mixed transcript window evicts rows and preserves paused reader state", async () => {
		const dispatch = (data: Data) => window.dispatchEvent(new MessageEvent("message", { data }));
		const rows = (start: number, count: number) => Array.from({ length: count }, (_, i) => {
			const n = start + i;
			return { role: "user", messageId: `window-${n}`, timestamp: 20_000 + n, content: `Window content ${n}. ${"Mixed height ".repeat(n % 6 * 11)}` };
		});
		const retainedTool = { type: "tool_execution_end", toolCallId: "window-tool", toolName: "bash", args: { command: "window tool" }, pilotPlacement: { transcriptIndex: 41, receipt: 1 }, result: { content: [{ type: "text", text: Array.from({ length: 50 }, (_, i) => `Evidence line ${i}`).join("\n") }] } };
		const page = { generation: 61, watermark: 12, anchor: "fixture/61/40/0/40", before: null, after: null, offset: 40, rootCount: 160, messages: rows(40, 120), subagents: [], runtimeEvents: [retainedTool] };
		const transcript = element(".transcript");
		const follow = element<HTMLButtonElement>(".follow-output");
		const mounted = () => transcript.querySelectorAll(":scope > [data-row-key]").length;
		const nav = (key: string) => { transcript.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); flush(); };
		const paint = Reflect.get(window, "testPaint") as (callback: FrameRequestCallback) => void;
		const measure = async () => {
			for (let i = 0; i < 2; i++) {
				const { promise, resolve } = Promise.withResolvers<void>();
				paint(() => resolve());
				await promise;
				flush();
			}
		};
		transcript.style.cssText = "height: 320px; flex: 0 0 320px; inline-size: 390px;";
		try {
			dispatch({ type: "reset", conversationId, messages: [], state: null, changes: [], diffGeneration: 0, inlineDiffSources: [], inflight: null, runningTools: [], presentation: { statuses: {}, widgets: {} }, subagents: [], transcriptPage: page });
			flush();
			await measure();
			check(mounted() < 80 && transcript.textContent?.includes("Window content 159."), "Follow must mount only the mixed tail");
			nav("Home");
			const history = card("window-tool");
			history.open = true;
			history.dispatchEvent(new Event("toggle"));
			const output = element<HTMLPreElement>(".out", history);
			output.style.maxHeight = "48px";
			output.scrollTop = 24;
			check(output.scrollTop === 24, "Fixture output must scroll");
			await measure();
			for (let i = 0; i < 4; i++) {
				nav("End"); await measure();
				check(!history.isConnected && mounted() < 80, "History traversal must evict old tool DOM and keep bounded mounts");
				nav("Home"); await measure();
				check(card("window-tool").open, "Remounted evidence lost its disclosure");
			}
			check(card("window-tool") !== history && element(".out", card("window-tool")).scrollTop === 24, "Remounted evidence lost its scroll position");
			nav("End"); await measure();
			const firstUser = element<HTMLElement>(':scope > .msg.user[data-row-key]', transcript);
			const nextKey = `root:window-${Number(firstUser.dataset.rowKey!.split('-').at(-1)) - 1}`;
			check(!transcript.querySelector(`[data-row-key="${nextKey}"]`), "Keyboard target must start unmounted");
			const restore = element<VscodeButton>('.msg-actions > vscode-button', firstUser);
			await restore.updateComplete;
			restore.focus({ preventScroll: true });
			const tab = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true });
			restore.dispatchEvent(tab);
			await measure();
			const focusedKey = document.activeElement?.closest('[data-row-key]')?.getAttribute('data-row-key');
			check(tab.defaultPrevented && focusedKey === nextKey, `Shift+Tab did not mount and focus ${nextKey}; focused ${focusedKey ?? document.activeElement?.tagName}`);
			element<VscodeTextarea>(".input").focus();
			const anchor = element(`[data-row-key="${nextKey}"]`);
			const anchorNumber = Number(nextKey.split('-').at(-1));
			transcript.scrollTop += anchor.getBoundingClientRect().top - transcript.getBoundingClientRect().top + 5;
			transcript.dispatchEvent(new Event("scroll"));
			await measure();
			const top = anchor.getBoundingClientRect().top;
			for (const key of [`root:window-${anchorNumber - 1}`, `root:window-${anchorNumber + 1}`]) {
				const neighbor = element(`[data-row-key="${key}"]`);
				neighbor.style.minHeight = `${neighbor.offsetHeight + 85}px`;
				await measure();
				check(Math.abs(anchor.getBoundingClientRect().top - top) <= 1, `Resizing ${key} moved the paused anchor`);
				neighbor.style.minHeight = "";
				await measure();
			}
			const composer = element<VscodeTextarea>(".input");
			composer.focus();
			event({ type: "message_end", message: { role: "assistant", content: "New live tail" }, messageId: "window-live" });
			await measure();
			check(Math.abs(anchor.getBoundingClientRect().top - top) <= 1 && document.activeElement === composer, "Live append moved a paused anchor or composer focus");
			follow.click(); flush(); await measure();
			check(follow.ariaPressed === "true" && transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight <= 1, "Follow did not resume at tail");
		} finally { transcript.removeAttribute("style"); }
	});
	run("native Copy preserves every selected row after wheeling past the mounted window", async () => {
		const transcript = conversation();
		const marker = (index: number) => `[copy-row:${index}]`;
		const row = (index: number) => {
			const found = [...transcript.querySelectorAll<HTMLElement>(":scope > .msg.user[data-row-key]")].find(candidate => candidate.textContent?.includes(marker(index)));
			check(found, `Missing visible selection row ${index}; mounted keys: ${JSON.stringify([...transcript.querySelectorAll<HTMLElement>(":scope > [data-row-key]")].map(candidate => candidate.dataset.rowKey))}`);
			return found;
		};
		const markers = (text: string) => JSON.stringify(text.match(/\[copy-row:\d+\]/g) ?? []);
		transcript.style.cssText = "height: 320px; flex: 0 0 320px; inline-size: 390px;";
		try {
			resetFixture({ messages: Array.from({ length: 120 }, (_, index) => ({
				role: "user", messageId: `copy-selection-${index}`, content: `Before ${marker(index)} after.`,
			})) });
			const jumpStart = element<HTMLButtonElement>('.header [aria-label="Jump to start"]');
			check(!jumpStart.disabled, "Jump to start must be available with the transcript rows loaded");
			jumpStart.click();
			await nextPaint();
			check(transcript.scrollTop <= 1, `Jump to start must expose the scrollport top (scrollTop=${transcript.scrollTop}, scrollHeight=${transcript.scrollHeight})`);
			check(![...transcript.querySelectorAll<HTMLElement>(":scope > [data-row-key]")].some(candidate => candidate.textContent?.includes(marker(119))), "Selecting the first three rows must not mount unvisited history");
			const selected = [row(0), row(1), row(2)];
			const neighbor = row(3);
			const viewport = transcript.getBoundingClientRect();
			const endpoint = (scope: HTMLElement, end: boolean) => {
				const text = element(".bubble p", scope).firstChild;
				check(text instanceof Text, "The native drag needs a text endpoint");
				const token = marker(end ? 2 : 0);
				const tokenStart = text.data.indexOf(token);
				check(tokenStart >= 0, `The visible row text must contain its marker: ${text.data}`);
				const offset = end ? tokenStart + token.length - 1 : tokenStart;
				const range = new Range();
				range.setStart(text, offset);
				range.setEnd(text, offset + 1);
				const bounds = range.getBoundingClientRect();
				const x = end ? bounds.right - bounds.width / 8 : bounds.left + bounds.width / 8;
				const y = bounds.top + bounds.height / 2;
				const hit = document.elementFromPoint(x, y);
				check(bounds.width > 0 && bounds.height > 0 && y > viewport.top && y < viewport.bottom && hit === text.parentElement,
					`Native endpoint missed its text (row=${scope.dataset.rowKey}, token=${token}, rect=${JSON.stringify({ left: bounds.left, top: bounds.top, width: bounds.width, height: bounds.height })}, viewport=${JSON.stringify({ top: viewport.top, bottom: viewport.bottom, scrollTop: transcript.scrollTop })}, hit=${hit?.outerHTML.slice(0, 100) ?? "none"})`);
				return { x, y };
			};
			const expected = JSON.stringify([marker(0), marker(1), marker(2)]);
			const from = endpoint(selected[0], false);
			const to = endpoint(selected[2], true);
			document.documentElement.dataset.selectionDrag = JSON.stringify([from, to]);
			await browserStep("selection-drag");
			const dragSelection = window.getSelection();
			const selectionText = dragSelection?.toString() ?? "";
			const selectionRows = [dragSelection?.anchorNode, dragSelection?.focusNode].map(node =>
				(node instanceof Element ? node : node?.parentElement)?.closest<HTMLElement>("[data-row-key]")?.dataset.rowKey);
			const selectedState = selected.map(item => ({ key: item.dataset.rowKey, connected: item.isConnected, top: item.getBoundingClientRect().top }));
			check(markers(selectionText) === expected, `Native drag did not select the three rows (selected=${JSON.stringify(selectionText)}, rows=${JSON.stringify(selectedState)}, anchors=${JSON.stringify(selectionRows)}, from=${JSON.stringify(from)}, to=${JSON.stringify(to)}, viewport=${JSON.stringify({ top: viewport.top, bottom: viewport.bottom, scrollTop: transcript.scrollTop })}, focus=${document.activeElement?.outerHTML.slice(0, 100)})`);
			const before = transcript.scrollTop;
			const wheel = { x: viewport.left + viewport.width / 2, y: viewport.top + viewport.height / 2, deltaY: transcript.scrollHeight };
			const wheelHit = document.elementFromPoint(wheel.x, wheel.y);
			check(wheelHit && transcript.contains(wheelHit), `Native wheel must target the scrollport (point=${JSON.stringify(wheel)}, hit=${wheelHit?.outerHTML.slice(0, 100) ?? "none"})`);
			document.documentElement.dataset.selectionWheel = JSON.stringify(wheel);
			await browserStep("selection-wheel");
			await observe(`native wheel to evict the neighboring row (before=${before}, after=${transcript.scrollTop}, neighbor=${neighbor.dataset.rowKey}:${neighbor.isConnected}, selected=${JSON.stringify(selected.map(row => ({ key: row.dataset.rowKey, connected: row.isConnected, top: row.getBoundingClientRect().top })))}, anchors=${JSON.stringify([window.getSelection()?.anchorNode, window.getSelection()?.focusNode].map(node => (node instanceof Element ? node : node?.parentElement)?.closest<HTMLElement>("[data-row-key]")?.dataset.rowKey))})`, () => transcript.scrollTop > before && !neighbor.isConnected);
			check(selected.every(item => item.isConnected), "Scrolling past overscan evicted part of the native selection");
			await browserStep("selection-copy");
			equal(markers(await navigator.clipboard.readText()), expected, "Native Copy must contain each selected row, in transcript order");
			const selection = window.getSelection();
			check(selection && !selection.isCollapsed, "Reading the clipboard must not clear the selection");
			selection.removeAllRanges();
			await observe("selection clearing alone to resume eviction", () => selected.every(item => !item.isConnected));
		} finally {
			window.getSelection()?.removeAllRanges();
			transcript.removeAttribute("style");
		}
	});
	const historySize = 1_500;
	const pageSize = 100;
	const token = (generation: number, row: number) => `regression/${generation}/${row}/0/${row + 1}`;
	const marker = (row: number) => `Retained transcript evidence ${row}.`;
	function pagedHistory(generation: number, offset: number) {
		return {
			generation, watermark: 0, offset, rootCount: historySize, anchor: token(generation, offset), supportsOldest: true,
			before: offset ? token(generation, offset) : null,
			after: offset + pageSize < historySize ? token(generation, offset + pageSize - 1) : null,
			messages: Array.from({ length: pageSize }, (_, i) => ({ role: "user", messageId: `retained-${offset + i}`, content: marker(offset + i) })),
			subagents: [], runtimeEvents: [],
		};
	}
	function openPagedHistory(generation: number, offset: number, drain = true): void {
		resetFixture({
			type: "init", meta: { id: conversationId, cwd: "/project", title: "Transcript paging fixture", status: "idle", pid: 1, socket: "", createdAt: 0, updatedAt: 0, changedFiles: 0 },
			commands: [], pendingUi: [], connected: true, home: "/home/test", queue: null, transcriptPage: pagedHistory(generation, offset),
		}, drain);
	}
	function pageRequests(generation: number): Data[] {
		return posted.filter(post => post.type === "requestTranscriptPage" && post.generation === generation);
	}
	function replyPage(request: Data, offset: number | null, retained: Data = {}): void {
		const generation = Number(request.generation);
		const page = offset === null ? null : { ...pagedHistory(generation, offset), ...retained };
		window.dispatchEvent(new MessageEvent("message", { data: { type: "transcriptPage", generation, requestId: request.requestId, page } }));
		flush();
	}
	function pagedFindReplies(generation: number, reply: (request: Data, offset: number) => void = replyPage): () => void {
		const replies = new Set<unknown>();
		return () => {
			for (const request of pageRequests(generation)) {
				if (typeof request.before !== "string" || replies.has(request.requestId)) continue;
				replies.add(request.requestId);
				reply(request, Number(request.before.split("/")[2]) - pageSize);
			}
		};
	}
	async function nextPaint(): Promise<void> {
		const paint = Reflect.get(window, "testPaint") as (callback: FrameRequestCallback) => void;
		const { promise, resolve } = Promise.withResolvers<void>();
		paint(() => resolve());
		await promise;
		flush();
	}
	async function observe<T>(what: string, read: () => T | undefined | false): Promise<T> {
		for (let i = 0; i < 90; i++) {
			const value = read();
			if (value !== undefined && value !== false) return value;
			await nextPaint();
		}
		throw new Error(`Did not observe ${what}`);
	}
	function firstVisible(transcript: HTMLElement): HTMLElement | undefined {
		const viewport = transcript.getBoundingClientRect();
		return [...transcript.querySelectorAll<HTMLElement>(":scope > .msg:not(.transcript-pinned)")].find(row => {
			const bounds = row.getBoundingClientRect();
			return bounds.bottom > viewport.top && bounds.top < viewport.bottom;
		});
	}
	const atTail = (transcript: HTMLElement) => transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop <= 1;
	const mountedRows = (transcript: HTMLElement) => transcript.querySelectorAll(":scope > [data-row-key]").length;

	for (const input of ["header buttons", "Home and End keys"] as const) {
		run(`${input} reach both real transcript endpoints without stepping through cursor pages`, async () => {
			const transcript = element(".transcript");
			const follow = element<HTMLButtonElement>('.header button[aria-label="Follow output"]');
			const start = element<VscodeButton>('.header [aria-label="Jump to start"]');
			const latest = element<VscodeButton>('.header [aria-label="Jump to latest"]');
			const generation = input === "header buttons" ? 71 : 72;
			check(start.parentElement === follow.parentElement && latest.parentElement === follow.parentElement, "Endpoint controls belong with Follow output");
			const activate = (key: "Home" | "End", button: VscodeButton) => {
				if (input === "header buttons") button.click();
				else {
					transcript.focus({ preventScroll: true });
					equal(document.activeElement, transcript, "Transcript needs a keyboard focus target");
					const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
					transcript.dispatchEvent(event);
					check(event.defaultPrevented, `${key} was left to the browser's local scrolling`);
				}
				flush();
			};
			transcript.style.cssText = "height: 320px; flex: 0 0 320px; inline-size: 390px;";
			try {
				openPagedHistory(generation, historySize - pageSize);
				await observe("initial follow at the latest evidence", () => follow.ariaPressed === "true" && atTail(transcript) && transcript.textContent?.includes(marker(historySize - 1)) === true);
				for (const button of [start, latest]) {
					await button.updateComplete;
					check(button.checkVisibility() && button.tabIndex === 0 && button.role === "button" && !button.disabled && !button.closest('[aria-hidden="true"]'), "Endpoint must be a visible, keyboard-accessible button");
					check(button.querySelector("svg") && !button.textContent?.trim(), "Endpoint control must be icon-only with an accessible name");
				}
				let offset = pageRequests(generation).length;
				activate("End", latest);
				equal(follow.ariaPressed, "true", "Jumping to the already visible tail must not disable Follow output");
				check(!pageRequests(generation).slice(offset).some(request => request.before === null), "Jumping to a loaded endpoint requested it again");
				offset = pageRequests(generation).length;
				activate("Home", start);
				const oldest = await observe("direct oldest request", () => pageRequests(generation).slice(offset).find(request => request.direction === "oldest"));
				equal(oldest.before, null, "Start must not walk older cursors");
				equal(pageRequests(generation).length - offset, 1, "Start must request a single page before reaching the endpoint");
				replyPage(oldest, 0);
				await observe("paused viewport showing the actual first evidence", () => follow.ariaPressed === "false" && firstVisible(transcript)?.textContent?.includes(marker(0)) === true);
				check(mountedRows(transcript) < pageSize && !transcript.textContent?.includes(marker(historySize - 1)), "Jumping to start must not leave the full transcript mounted");
				offset = pageRequests(generation).length;
				activate("End", latest);
				await observe("return to the already loaded tail while still paused", () => follow.ariaPressed === "false" && atTail(transcript) && transcript.textContent?.includes(marker(historySize - 1)) === true);
				check(!pageRequests(generation).slice(offset).some(request => request.before === null), "Returning to known tail evidence must not request it again");
				conversationId += "-paused";
				resetFixture();
				follow.click();
				const pausedGeneration = generation + 10;
				resetFixture({ transcriptPage: pagedHistory(pausedGeneration, 0) });
				check(follow.ariaPressed === "false" && !transcript.textContent?.includes(marker(historySize - 1)), "The paused fixture must not load the tail before navigation");
				offset = pageRequests(pausedGeneration).length;
				activate("End", latest);
				const tail = await observe("direct tail request", () => pageRequests(pausedGeneration).slice(offset).find(request => request.before === null && request.direction === undefined));
				equal(pageRequests(pausedGeneration).length - offset, 1, "Latest must request only the tail, not intermediate pages");
				replyPage(tail, historySize - pageSize);
				await observe("actual latest evidence without turning on Follow output", () => follow.ariaPressed === "false" && atTail(transcript) && transcript.textContent?.includes(marker(historySize - 1)) === true);
				check(mountedRows(transcript) < pageSize, "Jumping to latest mounted an unbounded number of rows");
			} finally { transcript.removeAttribute("style"); }
		});
	}
	run("idle tail prefetch warms a neighborhood, not the full retained history", async () => {
		const generation = 77;
		const transcript = element(".transcript");
		const follow = element<HTMLButtonElement>(".follow-output");
		const newest = historySize - pageSize;
		transcript.style.cssText = "height: 320px; flex: 0 0 320px; inline-size: 390px;";
		try {
			openPagedHistory(generation, newest);
			let served = 0;
			for (let frame = 0; frame < 16; frame++) {
				for (const request of pageRequests(generation).slice(served)) {
					equal(request.before, token(generation, newest - served * pageSize), "An idle tail must warm contiguous earlier evidence");
					check(request.direction === undefined && ++served <= 5, "Idle prefetch must stop before fetching the entire history");
					replyPage(request, newest - served * pageSize);
				}
				await nextPaint();
				check(follow.ariaPressed === "true" && atTail(transcript) && mountedRows(transcript) < pageSize, "Idle prefetch disturbed Follow output or mounted the warm buffer");
			}
			check(served >= 2 && pageRequests(generation).length === served, "Idle prefetch did not settle with several pages of nearby history ready");
		} finally { transcript.removeAttribute("style"); }
	});
	run("cursor prefetch warms and refills the virtual transcript without moving the viewport", async () => {
		const generation = 73;
		const transcript = element(".transcript");
		const follow = element<HTMLButtonElement>(".follow-output");
		const newest = historySize - pageSize;
		const warm = (cursor: number, newer = false) => observe(`${newer ? "newer" : "older"} prefetch at ${cursor}`, () =>
			pageRequests(generation).find(request => request.before === token(generation, cursor) && request.direction === (newer ? "newer" : undefined)));
		const scroll = (top: number) => {
			transcript.scrollTop = top;
			transcript.dispatchEvent(new Event("scroll"));
			flush();
		};
		transcript.style.cssText = "height: 320px; flex: 0 0 320px; inline-size: 390px;";
		try {
			openPagedHistory(generation, newest, false);
			for (let i = 0; i < 12 && !transcript.textContent?.includes(marker(historySize - 1)); i++) advanceFrame();
			check(transcript.textContent?.includes(marker(historySize - 1)), "The initial tail page did not paint");
			equal(pageRequests(generation).length, 0, "Cursor prefetch started before the initial tail was painted");
			const older = await warm(newest);
			check(follow.ariaPressed === "true" && atTail(transcript), "The initial tail is usable without waiting for prefetch replies");
			follow.click();
			flush();
			const anchor = firstVisible(transcript);
			check(anchor?.dataset.rowKey, "Expected a visible reader anchor");
			const key = anchor.dataset.rowKey;
			const top = anchor.getBoundingClientRect().top;
			replyPage(older, newest - pageSize);
			replyPage(await warm(newest - pageSize), newest - 2 * pageSize);
			await nextPaint();
			const restored = firstVisible(transcript);
			check(restored?.dataset.rowKey === key && Math.abs(restored.getBoundingClientRect().top - top) <= 1, "Older prefetch moved the paused reader anchor");
			check(mountedRows(transcript) < pageSize, "Merging warm pages mounted the entire loaded range");
			const refill = await warm(newest - 2 * pageSize);
			replyPage(refill, newest - 3 * pageSize);
			scroll(transcript.clientHeight * 2);
			await observe("scrolling into warmed older evidence before reaching the fallback", () => {
				const row = Number(/evidence (\d+)\./.exec(firstVisible(transcript)?.textContent ?? "")?.[1]);
				return row >= newest - 3 * pageSize && row < newest - 2 * pageSize && transcript.scrollTop > transcript.clientHeight;
			});
			const nearStart = firstVisible(transcript);
			check(nearStart, "Missing reader anchor during older refill");
			const startTop = nearStart.getBoundingClientRect().top;
			replyPage(await warm(newest - 3 * pageSize), newest - 4 * pageSize);
			await nextPaint();
			check(firstVisible(transcript)?.dataset.rowKey === nearStart.dataset.rowKey && Math.abs(nearStart.getBoundingClientRect().top - startTop) <= 1, "Older refill shifted the viewport");

			element<VscodeButton>('.header [aria-label="Jump to start"]').click();
			const oldest = await observe("oldest request before newer prefetch", () => pageRequests(generation).find(request => request.direction === "oldest"));
			replyPage(oldest, 0);
			// A request issued by the previous scroll may still be in flight; finish it to unblock the new direction.
			const pendingOlder = pageRequests(generation).find(request => request.before === token(generation, newest - 4 * pageSize));
			if (pendingOlder) replyPage(pendingOlder, newest - 5 * pageSize);
			const newer = await warm(pageSize - 1, true);
			const first = firstVisible(transcript);
			check(first && first.textContent?.includes(marker(0)), "Missing oldest evidence before newer prefetch");
			const firstTop = first.getBoundingClientRect().top;
			replyPage(newer, pageSize);
			replyPage(await warm(2 * pageSize - 1, true), 2 * pageSize);
			replyPage(await warm(3 * pageSize - 1, true), 3 * pageSize);
			await nextPaint();
			check(firstVisible(transcript)?.dataset.rowKey === first.dataset.rowKey && Math.abs(first.getBoundingClientRect().top - firstTop) <= 1, "Newer prefetch moved the paused reader anchor");
			await observe("scrolling into warmed newer evidence without using the fallback button", () => {
				if (/evidence 3\d\d\./.test(firstVisible(transcript)?.textContent ?? "")) return true;
				scroll(transcript.scrollTop + transcript.clientHeight * 1.5);
				return false;
			});
			const nearEnd = firstVisible(transcript);
			check(nearEnd, "Missing reader anchor during newer refill");
			const endTop = nearEnd.getBoundingClientRect().top;
			replyPage(await warm(4 * pageSize - 1, true), 4 * pageSize);
			await nextPaint();
			check(firstVisible(transcript)?.dataset.rowKey === nearEnd.dataset.rowKey && Math.abs(nearEnd.getBoundingClientRect().top - endTop) <= 1, "Newer refill shifted the viewport");
			check(mountedRows(transcript) < pageSize, "Traversing both directions mounted the whole buffered range");
			const stale = await warm(5 * pageSize - 1, true);
			conversationId += "-replacement";
			resetFixture({ messages: [{ role: "user", messageId: "replacement", content: "Replacement transcript." }] });
			const replacementHeight = transcript.scrollHeight;
			replyPage(stale, 5 * pageSize);
			check(transcript.textContent?.includes("Replacement transcript.") && transcript.scrollHeight === replacementHeight, "A pending prefetch page crossed a conversation reset");
		} finally { transcript.removeAttribute("style"); }
	});
	run("Find reveals rendered root and tool Markdown but retains literal peer messages and plain output", async () => {
		const transcript = conversation();
		const search = element<VscodeTextfield>(".find-input");
		const status = element(".find-status");
		const close = element('.find-bar [aria-label="Close find"]');
		const latest = element('.header [aria-label="Jump to latest"]');
		const destination = (name: string) => `https://example.test/hidden-${name}`;
		const imageSrc = `${remoteImageUrl}?projection-linked-label`;
		const linkedGuide = destination("linked-label-guide");
		const markdown = (name: string) => name === "user"
			? `Open [R&amp;D ![badge](${imageSrc})report](${linkedGuide}).`
			: `Open **${name} R&amp;D** notes [reference](${destination(name)}).`;
		const literal = (name: string) => `Inspect **${name} R&amp;D** verbatim.`;
		const content = (text: string) => [{ type: "text", text }];
		const tool = (name: string) => `[data-tool-call-id="projection-${name}"]`;
		const find = async (query: string) => {
			window.getSelection()?.removeAllRanges();
			search.value = query;
			document.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
			await settle();
		};
		const write = (name: string, path: string, text: string) => {
			const call = { toolCallId: `projection-${name}`, toolName: "write" };
			event({ type: "tool_execution_start", ...call, args: { path, content: text } });
			event({ type: "tool_execution_end", ...call, result: { content: [] } });
		};
		try {
			event({ type: "message_end", messageId: "projection-user", message: { role: "user", content: markdown("user") } });
			const userRow = element<HTMLElement>(".msg.user[data-row-key]", transcript);
			const userKey = userRow.dataset.rowKey;
			check(userKey?.startsWith("root:"), `The rendered user row must expose its real root key: ${userKey ?? "missing"}`);
			const userSelector = `[data-row-key=${JSON.stringify(userKey)}]`;
			event({ type: "message_end", messageId: "projection-assistant", message: assistant(markdown("assistant")) });
			const assistantRow = element<HTMLElement>(".msg.assistant[data-row-key]", transcript);
			const assistantKey = assistantRow.dataset.rowKey;
			check(assistantKey?.startsWith("root:"), `The rendered assistant row must expose its real root key: ${assistantKey ?? "missing"}`);
			const assistantSelector = `[data-row-key=${JSON.stringify(assistantKey)}]`;
			const rendered = [
				["user", userSelector, ".bubble"], ["assistant", assistantSelector, ".md"],
				["reply", tool("reply"), ".tool-reply-body"], ["cumulative", tool("cumulative"), ".tool-reply-body"],
				["eval", tool("eval"), ".tool-eval-output .md"], ["task", tool("task"), ".tool-output .md"],
			] as const;
			const plain = [["peer", tool("peer"), ".tool-message-body"], ["stdout", tool("cumulative"), ".tool-output .out"]] as const;
			const originalRows: HTMLElement[] = [userRow, assistantRow];
			write("reply", "out://projection", markdown("reply"));
			originalRows.push(element(".tool-reply-body", transcript));
			write("peer", "agent://Unavailable", literal("peer"));
			originalRows.push(element(".tool-message-body", transcript));
			event({ type: "tool_execution_end", toolCallId: "projection-cumulative", toolName: "bash", result: { content: content(literal("stdout")), details: { replies: [markdown("cumulative")] } } });
			originalRows.push(element(".tool-reply-body", transcript), element(".tool-output .out", transcript));
			const cell = markdown("eval");
			const cells = [{ index: 0, code: "print(1)", status: "complete", output: cell, views: [{ text: cell, view: { kind: "markdown", text: cell } }] }];
			event({ type: "tool_execution_end", toolCallId: "projection-eval", toolName: "eval", result: { content: content(cell), details: { cells } } });
			originalRows.push(element(".tool-eval-output .md", transcript));
			event({ type: "tool_execution_end", toolCallId: "projection-task", toolName: "task", result: { content: content(markdown("task")) } });
			originalRows.push(element(".tool-output .md", transcript));
			document.documentElement.dataset.imageRequestPath = new URL(imageSrc).pathname + new URL(imageSrc).search;
			await browserStep("image-requests");
			equal(Number(document.documentElement.dataset.imageRequests), 0, "A mounted remote image placeholder must not fetch its source");
			for (let index = 0; index < 120; index++) event({ type: "message_end", messageId: `after-projection-${index}`, message: assistant(`Later projection fixture row ${index}.`) }, false);
			await observe("all the projected outputs to leave the mounted transcript", () => originalRows.every(row => !row.isConnected));
			await find(linkedGuide);
			equal(status.textContent, "No matches", "Find must exclude a Markdown link destination inside an unmounted image label");
			check(!transcript.querySelector(userSelector), "Searching a hidden link destination must not mount the user row");

			for (const [name, selector] of rendered) {
				for (const excluded of [`${name} R&amp;D`, `**${name} R&amp;D**`, destination(name)]) {
					await find(excluded);
					equal(status.textContent, "No matches", `Find must exclude Markdown source ${excluded}`);
					check(!transcript.querySelector(selector), `A source-only query must not mount the ${name} output`);
				}
			}
			for (const [name, selector] of plain) {
				await find(`${name} R&D`);
				equal(status.textContent, "No matches", `Find must not decode literal ${name} text`);
				check(!transcript.querySelector(selector), `A decoded query must not mount literal ${name} output`);
			}

			const reveal = async (selector: string, body: string, query: string) => {
				check(!transcript.querySelector(selector), "The output must start unmounted for each reveal");
				await find(query);
				equal(status.textContent, "1/1", `Find must locate exactly one ${query}`);
				const hit = element(`${selector} ${body} mark.current`, transcript);
				check(hit.checkVisibility() && hit.textContent === query, `Find must reveal the exact ${query} in its owning output`);
			};
			const evict = async (selector: string) => {
				close.click();
				latest.click();
				await observe("the recently revealed Find hit to unmount at the tail", () => atTail(transcript) && !transcript.querySelector(selector));
			};
			for (const [name, selector, body] of rendered) {
				const query = name === "user" ? "R&D report" : `${name} R&D`;
				const matchBody = name === "user" ? `${body} a` : `${body} strong`;
				await reveal(selector, matchBody, query);
				if (name === "user") {
					const mounted = element(selector, transcript);
					const consent = element<HTMLButtonElement>("button.md-img-load", mounted);
					const link = element<HTMLAnchorElement>(".bubble a.ext-link", mounted);
					check(consent.parentElement === link.parentElement && !!(consent.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING) && !link.contains(consent),
						"The linked-image consent placeholder must precede, not nest inside, its enclosing link");
					equal(consent.dataset.src, imageSrc, "The inert placeholder retains its remote source without loading it");
					equal(link.dataset.url, linkedGuide, "The enclosing link retains its destination");
					check(!mounted.querySelector(`img[src=${JSON.stringify(imageSrc)}]`), "Find must not load a remote image while revealing its label");
					await find(linkedGuide);
					equal(status.textContent, "No matches", "A mounted Markdown link destination remains unsearchable");
					await find(query);
					equal(status.textContent, "1/1", "Mounted Find must match the linked image's displayed label");
					equal([...mounted.querySelectorAll(`${body} mark.find-hit`)].map(hit => hit.textContent).join(""), query, "Mounted highlight covers the linked label in its visible order");
					await browserStep("image-requests");
					equal(Number(document.documentElement.dataset.imageRequests), 0, "Searching the mounted placeholder must not fetch the remote image");
				} else if (name === "assistant") {
					const mounted = element(selector, transcript);
					const mountedQuery = `${query} notes`;
					await find(mountedQuery);
					equal(status.textContent, "1/1", "Mounted root Find must count a phrase across bold formatting once");
					equal([...mounted.querySelectorAll(`${body} mark.find-hit`)].map(hit => hit.textContent).join(""), mountedQuery, "Fragment highlights must cover the whole phrase");
					equal(element(`${body} strong`, mounted).textContent, query, "Find must preserve the bold text and its formatting");
				}
				await evict(selector);
			}
			for (const [name, selector, body] of plain) {
				await reveal(selector, body, `**${name} R&amp;D**`);
				await evict(selector);
			}
		} finally {
			close.click();
			search.value = "";
		}
	});
	run("Find searches retained evidence beyond the warmed cursor range without mounting it", async () => {
		const generation = 74;
		const transcript = element(".transcript");
		const search = element<VscodeTextfield>(".find-input");
		const saved = search.value;
		const answerPages = pagedFindReplies(generation);
		const match = marker(43);
		const fallback = '.find-bar [title="Render earlier messages so their matches can be shown"]';
		transcript.style.cssText = "height: 320px; flex: 0 0 320px; inline-size: 390px;";
		try {
			openPagedHistory(generation, historySize - pageSize);
			search.value = match;
			document.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
			await observe("Find identifies a match outside the loaded transcript", () => {
				answerPages();
				return element(".find-status").textContent === "Matches in earlier messages";
			});
			check(pageRequests(generation).some(request => request.before === token(generation, pageSize)), "Find must walk cursors to the oldest evidence even when that page is not warmed");
			check(element(fallback).checkVisibility() && !transcript.textContent?.includes(match) && mountedRows(transcript) < pageSize, "Find mounted the retained match before it was revealed");
			const earlier = element<HTMLButtonElement>(fallback);
			for (let i = 0; i < historySize / pageSize && earlier.checkVisibility(); i++) {
				earlier.click();
				await observe("Find reveals the next page of matching history", () => {
					answerPages();
					return !earlier.disabled && !/^(Searching|Showing)/.test(element(".find-status").textContent ?? "");
				});
			}
			check(transcript.querySelector("mark.current")?.textContent === match && mountedRows(transcript) < pageSize, "Find could not reveal and select the deferred match within the DOM bound");
		} finally {
			element('.find-bar [aria-label="Close find"]').click();
			search.value = saved;
			transcript.removeAttribute("style");
		}
	});
	run("Find discovers earlier task thinking and rendered snapshot text, but not raw evidence", async () => {
		const generation = 78;
		const agent = "EarlierSnapshotWorker";
		const label = "Engineering notes";
		const url = "https://example.test/retained-snapshot-destination";
		const markdown = [`R&amp;D updates [${label}](${url})`, "", "Separate notes"].join("\n");
		const entry = { id: "snapshot:0", kind: "snapshot", done: true, text: markdown, placement: { transcriptIndex: 43, receipt: 1 } };
		const headline = "Check whether the provider counted the full retry budget";
		const remainder = "Compare the recorded attempts";
		const metadata = "hidden-provider-diagnostic";
		const signature = "hidden-provider-signature";
		const thinking = { type: "thinking", thinking: [`**${headline}**`, remainder].join("\n"), summary: true, providerNote: metadata, signature };
		const thought = { id: "message:assistant:earlier-thinking", kind: "message", done: true, placement: { transcriptIndex: 43, receipt: 2 }, message: { role: "assistant", content: [thinking] } };
		const subagents = [{ type: "subagent_lifecycle", payload: { id: agent, status: "completed", transcriptIndex: 43, transcript: { entries: [entry, thought] } } }];
		const answerPages = pagedFindReplies(generation, (request, offset) => replyPage(request, offset, offset === 0 ? { subagents } : undefined));
		const transcript = element(".transcript");
		const row = `.task-snapshot-card[data-agent-id="${agent}"]`;
		const thoughtRow = `.sa-entry[data-agent-id="${agent}"][data-entry-id="${thought.id}"]`;
		const search = element<VscodeTextfield>(".find-input");
		const status = element(".find-status");
		const earlier = element<HTMLButtonElement>('.find-bar [title="Render earlier messages so their matches can be shown"]');
		const settleSearch = () => observe("Find finishes searching or revealing the earlier snapshot", () => {
			answerPages();
			return !earlier.disabled && !/^(Searching|Showing)/.test(status.textContent ?? "");
		});
		const find = (query: string) => {
			window.getSelection()?.removeAllRanges();
			search.value = query;
			document.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
			equal(search.value, query, "Find opened with the requested query");
			return settleSearch();
		};
		transcript.style.cssText = "height: 320px; flex: 0 0 320px; inline-size: 390px;";
		try {
			openPagedHistory(generation, historySize - pageSize);
			check(!transcript.querySelector(row), "The earlier snapshot must start unmounted");
			check(!transcript.querySelector(thoughtRow), "The earlier task thought must start unmounted");
			for (const query of [`${headline}...`, "Thinking ·", metadata, signature]) {
				await find(query);
				check(status.textContent === "No matches" && !earlier.checkVisibility() && !transcript.querySelector(thoughtRow), `Find must not offer a phantom task summary match for ${query}`);
			}
			for (const query of [headline, remainder]) {
				await find(query);
				check(status.textContent === "Matches in earlier messages" && earlier.checkVisibility() && !transcript.querySelector(thoughtRow), `Find must discover the exact task summary text while unmounted: ${query}`);
			}
			for (const excluded of [url, "R&amp;D", `[${label}]`, `${label} Separate`]) {
				await find(excluded);
				check(status.textContent === "No matches" && !earlier.checkVisibility() && !transcript.querySelector(row), `Find offered a phantom earlier snapshot match for ${excluded}`);
			}
			for (const query of [label, "R&D"]) {
				await find(query);
				check(status.textContent === "Matches in earlier messages" && earlier.checkVisibility() && !transcript.querySelector(row), `Find did not discover ${query} in the unmounted snapshot (status: ${status.textContent}; earlier action: ${earlier.checkVisibility()}; mounted: ${!!transcript.querySelector(row)})`);
			}
			for (let i = 0; i < historySize / pageSize && earlier.checkVisibility(); i++) {
				earlier.click();
				await settleSearch();
			}
			const snapshot = element<HTMLDetailsElement>(row, transcript);
			const decoded = snapshot.querySelector(".md mark.current");
			check(snapshot.open && decoded?.checkVisibility() && decoded.textContent === "R&D" && status.textContent === "1/1", "Find did not reveal, expand and highlight the decoded snapshot text exactly once");
			const source = element<HTMLDetailsElement>(".sa-snapshot-source", snapshot);
			element("summary", source).click();
			await observe("the exact snapshot source opens", () => source.open && source.querySelector("pre")?.textContent === markdown);
			await find(url);
			equal(status.textContent, "No matches", "Find counted the destination in the open snapshot source");
			snapshot.open = false;
			await find(label);
			const link = snapshot.querySelector(".md a mark.current");
			check(snapshot.open && source.open && link?.checkVisibility() && link.textContent === label && status.textContent === "1/1", "Find did not expand the mounted snapshot and highlight only the rendered link label with its source open");

			element('.find-bar [aria-label="Close find"]').click();
			element('.header [aria-label="Jump to latest"]').click();
			await observe("the loaded snapshot leaves the DOM at the tail", () => atTail(transcript) && !snapshot.isConnected);
			await find(`${label} Separate`);
			check(!earlier.checkVisibility() && !transcript.querySelector(row), "A cross-paragraph query must not mount the loaded snapshot");
			equal(status.textContent, "No matches", "Find must not match across snapshot paragraphs");
			const inlinePhrase = `updates ${label}`;
			await find(inlinePhrase);
			const remounted = element(`${row} .md`, transcript);
			check(remounted.checkVisibility() && remounted.querySelector("mark.current") && status.textContent === "1/1" && !earlier.checkVisibility(), "Find must remount the loaded snapshot and highlight across its inline link without paging");
			equal([...remounted.querySelectorAll("mark.find-hit")].map(hit => hit.textContent).join(""), inlinePhrase, "Highlight fragments must cover the full phrase across the link");
			equal(element("a", remounted).textContent, label, "Find must preserve the link and its visible label");

			await find(headline);
			const summary = element<HTMLDetailsElement>(`${thoughtRow} details.thinking-summary`, transcript);
			const headlineMatch = summary.querySelector(".thinking-summary-headline mark.current");
			check(!summary.open && headlineMatch?.checkVisibility() && headlineMatch.textContent === headline && status.textContent === "1/1", "Find must highlight the earlier task headline once without expanding it");
			await find(remainder);
			const lineMatch = summary.querySelector(".thinking-summary-line mark.current");
			check(summary.open && lineMatch?.checkVisibility() && lineMatch.textContent === remainder && status.textContent === "1/1", "Find must expand the earlier task summary only to highlight the matching remainder");
		} finally {
			element('.find-bar [aria-label="Close find"]').click();
			search.value = "";
			transcript.removeAttribute("style");
		}
	});
	for (const newer of [false, true]) {
		run(`the ${newer ? "later" : "earlier"}-page fallback can retry an unavailable warm cursor`, async () => {
			const generation = newer ? 76 : 75;
			const offset = newer ? 0 : historySize - pageSize;
			const transcript = element(".transcript");
			const follow = element<HTMLButtonElement>(".follow-output");
			const cursor = token(generation, newer ? pageSize - 1 : offset);
			const direction = newer ? "newer" : undefined;
			const revealFallback = () => {
				transcript.scrollTop = newer ? transcript.scrollHeight : 0;
				transcript.dispatchEvent(new Event("scroll"));
				flush();
			};
			transcript.style.cssText = "height: 320px; flex: 0 0 320px; inline-size: 390px;";
			try {
				if (newer) follow.click();
				openPagedHistory(generation, offset);
				const first = await observe("automatic cursor request", () => pageRequests(generation).find(request => request.before === cursor && request.direction === direction));
				replyPage(first, null);
				await nextPaint();
				if (!newer) follow.click();
				revealFallback();
				const selector = newer ? ".transcript > .earlier-btn[data-row-key]" : ".transcript > .earlier-btn:not([data-row-key])";
				const fallback = element<VscodeButton>(selector);
				check(fallback.checkVisibility() && !fallback.disabled, "An unavailable transcript page must leave a usable fallback");
				const previous = pageRequests(generation).length;
				fallback.click();
				const retry = await observe("fallback retries the same missing page", () => pageRequests(generation).slice(previous).find(request => request.before === cursor && request.direction === direction));
				const adjacent = offset + (newer ? pageSize : -pageSize);
				replyPage(retry, adjacent);
				revealFallback();
				await observe("retained evidence after retry", () => transcript.textContent?.includes(marker(newer ? adjacent + pageSize - 1 : adjacent)) === true);
			} finally { transcript.removeAttribute("style"); }
		});
	}
	const localImageUrl = `data:image/png;base64,${tinyPng}`;
	const conversation = () => element('[role="region"][aria-label="Conversation"]');
	const zoom = (label: string, scope: ParentNode) => element<HTMLButtonElement>(`button[aria-label=${JSON.stringify(`Zoom image: ${label}`)}]`, scope);
	async function browserStep(step: "Tab" | "Shift+Tab" | "Enter" | "Space" | "Escape" | "Home" | "pointer-click" | "pointer-away" | "selection-drag" | "selection-wheel" | "selection-copy" | "image-requests"): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		document.addEventListener("test-browser-step", () => resolve(), { once: true });
		document.documentElement.dataset.browserStep = step;
		await promise;
		await nextPaint();
	}
	async function pointerClick(target: HTMLElement): Promise<void> {
		target.scrollIntoView({ block: "nearest", inline: "nearest" });
		await nextPaint();
		const { left, top, width, height } = target.getBoundingClientRect();
		check(width > 0 && height > 0, "The pointer target must be rendered and have a hit area");
		document.documentElement.dataset.pointerTarget = JSON.stringify([left + width / 2, top + height / 2]);
		await browserStep("pointer-click");
	}
	async function tabTo(control: HTMLElement): Promise<void> {
		await updated();
		conversation().focus();
		equal(document.activeElement, conversation(), "Keyboard traversal starts in Conversation");
		for (let i = 0; i < 24 && document.activeElement !== control; i++) await browserStep("Tab");
		equal(document.activeElement, control, `Tab must reach ${control.getAttribute("aria-label") ?? control.textContent}`);
	}
	function checkThemedFocus(control: HTMLElement, label: string): void {
		const { outlineStyle, outlineWidth, outlineColor } = getComputedStyle(control);
		const focusVisible = control.matches(":focus-visible");
		check(document.activeElement === control && focusVisible && outlineStyle === "solid" && outlineWidth === "2px" && outlineColor === focusBorder,
			`${label} must keep the themed keyboard outline; focus=${document.activeElement?.outerHTML.slice(0, 120)} focus-visible=${focusVisible} outline=${outlineStyle} ${outlineWidth} ${outlineColor}`);
	}
	async function openPreview(label: string, src: string): Promise<HTMLDialogElement> {
		await browserStep("Enter");
		const preview = element<HTMLDialogElement>(`dialog:modal[aria-label=${JSON.stringify(`Image preview: ${label}`)}]`);
		const close = [...preview.querySelectorAll("button")].find(button => (button.getAttribute("aria-label") ?? button.textContent) === "Close image preview");
		check(close, "Preview offers a named Close button");
		equal(document.activeElement, close, "Opening an image focuses its Close button");
		equal(element<HTMLImageElement>("img", preview).src, src, "Preview displays the selected image");
		return preview;
	}
	async function closePreview(preview: HTMLDialogElement, key: "Enter" | "Escape", focus: HTMLElement): Promise<void> {
		await browserStep(key);
		await observe(`preview dismissal and focus on ${focus.getAttribute("aria-label")}`, () => !preview.open && document.activeElement === focus);
	}
	for (const [surface, label] of [
		["draft", "draft.png"], ["sent", "Sent image"], ["received Markdown", "Received screenshot"], ["received structured", "Received image"],
	] as const) {
		run(`${surface} image opens by keyboard and restores the original zoom button`, async () => {
			const block = { type: "image", mimeType: "image/png", data: tinyPng };
			if (surface === "draft") {
				event({ type: "message_end", messageId: "draft-image-context", message: assistant("Attach a screenshot") });
				// Use the second of two identically named attachments to distinguish identity from a name match.
				const attachment = { name: label, data: tinyPng, mimeType: "image/png" };
				window.dispatchEvent(new MessageEvent("message", { data: { type: "attachFiles", images: [attachment, { ...attachment }], files: [] } }));
				flush();
			} else {
				const message = surface === "sent"
					? { role: "user", timestamp: ++sequence, content: [{ type: "text", text: "Here is my screenshot" }, block] }
					: surface === "received Markdown" ? assistant(`![${label}](${localImageUrl})`) : assistant("", [block]);
				event({ type: "message_end", messageId: "image-message", message });
			}
			const opener = zoom(label, surface === "draft" ? element(".attachments .att-image:nth-child(2)") : conversation());
			await tabTo(opener);
			const preview = await openPreview(label, localImageUrl);
			for (const key of ["Tab", "Shift+Tab"] as const) {
				await browserStep(key);
				check(preview.contains(document.activeElement), `${key} escaped the modal into the chat`);
			}
			await closePreview(preview, surface === "sent" ? "Enter" : "Escape", opener);
		});
	}
	for (const format of ["Markdown", "structured"] as const) {
		run(`remote ${format} image is not fetched until consent, then focuses its named zoom action`, async () => {
			const label = "Remote screenshot";
			const src = `${remoteImageUrl}?${format}`;
			const message = format === "Markdown" ? assistant(`![${label}](${src})`) : assistant("", [{ type: "image", url: src, alt: label }]);
			event({ type: "message_end", messageId: "remote-image", message });
			const consent = element<HTMLButtonElement>("button.md-img-load", conversation());
			check(consent.textContent?.includes(src), "Consent discloses the image source");
			await tabTo(consent);
			const url = new URL(src);
			document.documentElement.dataset.imageRequestPath = url.pathname + url.search;
			await browserStep("image-requests");
			check(!conversation().querySelector(`img[src=${JSON.stringify(src)}]`), "Remote image is not rendered before consent");
			equal(Number(document.documentElement.dataset.imageRequests), 0, "Rendering and tabbing to consent must not request the remote image");
			await browserStep("Enter");
			const opener = zoom(label, conversation());
			equal(document.activeElement, opener, "Consent transfers focus to the replacement zoom action");
			check(!consent.isConnected && !document.querySelector("dialog:modal"), "Consent must load the image without opening the preview");
			await element<HTMLImageElement>("img", opener).decode();
			await browserStep("image-requests");
			check(Number(document.documentElement.dataset.imageRequests) > 0, "The local image server must receive the consented request");
			await closePreview(await openPreview(label, src), "Escape", opener);
		});
	}
	run("image preview returns focus to Conversation when following new output evicts its opener", async () => {
		const label = "Earlier screenshot";
		event({ type: "message_end", messageId: "earlier-image", message: assistant(`![${label}](${localImageUrl})`) });
		const transcript = conversation();
		const opener = zoom(label, transcript);
		await tabTo(opener);
		const preview = await openPreview(label, localImageUrl);
		for (let i = 0; i < 60; i++) {
			event({ type: "message_end", messageId: `later-output-${i}`, message: assistant(`Later output ${i}`) }, false);
		}
		await observe("the original zoom button to leave the mounted transcript", () => !opener.isConnected);
		await closePreview(preview, "Escape", transcript);
		await browserStep("Home");
		check(zoom(label, transcript).checkVisibility(), "The original image is still available in retained conversation history");
	});

	run("marked narration becomes visible reply text and is copied before the final answer on live and reopened turns", () => {
		const messageId = "narrated-answer";
		const narration = "I’ll compare the two revisions.";
		const final = "The revisions agree.";
		const privateThought = { type: "thinking", thinking: "Private reasoning must stay private", thinkingSignature: "private-signature" };
		const draft = { type: "thinking", thinking: narration, thinkingSignature: "narration-signature" };
		const initial = assistant("", [privateThought, draft]);
		event({ type: "message_start", messageId, message: initial });
		const turn = () => element(".transcript > .msg.assistant");
		check(!turn().innerText.includes(narration), "Unmarked draft reasoning stays out of the visible reply");
		const marked = { ...initial, content: [privateThought, { ...draft, narration: true }] };
		event({ type: "message_update", messageId, message: marked, assistantMessageEvent: { type: "thinking_end", partial: marked, contentIndex: 1, content: narration } });
		equal(turn().innerText.split(narration).length, 2, "The marker makes narration visible exactly once before completion");
		const message = { ...initial, messageId, content: [...marked.content, { type: "text", text: final }] };
		event({ type: "message_end", messageId, message });
		function checkReply(): void {
			const rendered = turn().innerText;
			check(rendered.split(narration).length === 2 && rendered.indexOf(narration) < rendered.indexOf(final), "Narration is shown once before the final prose");
			check(!rendered.includes(privateThought.thinking), "Private reasoning stays out of the visible reply");
			copy(turn(), [narration, final].join("\n\n"), "Copy response");
		}
		checkReply();
		resetFixture({ conversationId: `${conversationId}-reopened`, messages: [message] });
		checkReply();
	});

	run("a wide sent GFM table scrolls to the last column without panning Conversation", () => {
		const viewport = conversation();
		viewport.style.inlineSize = "300px";
		try {
			const columns = Array.from({ length: 40 }, (_, index) => `Column ${index + 1}`);
			const cells = columns.map((_, index) => index === columns.length - 1 ? "Last cell" : "A long value");
			const markdown = [columns, columns.map(() => "---"), cells].map(row => `| ${row.join(" | ")} |`).join("\n");
			event({ type: "message_end", messageId: "wide-sent-table", message: { role: "user", timestamp: ++sequence, content: markdown } });
			const table = element<HTMLTableElement>(".msg.user .bubble table", viewport);
			const last = element("td:last-child", table);
			check(table.scrollWidth > table.clientWidth && last.getBoundingClientRect().right > table.getBoundingClientRect().right, "The last column starts beyond the table viewport");
			table.scrollLeft = table.scrollWidth;
			equal(last.textContent, "Last cell", "The last column keeps its original content");
			check(table.scrollLeft > 0 && last.getBoundingClientRect().right <= table.getBoundingClientRect().right + 1, "The last column becomes reachable by scrolling only the table");
			viewport.scrollLeft = viewport.scrollWidth;
			check(viewport.scrollLeft === 0 && viewport.scrollWidth === viewport.clientWidth, "Conversation must not pan horizontally");
		} finally { viewport.style.removeProperty("inline-size"); }
	});

	run("adjacent turns expose speaker cues in reading order without adding Find matches", async () => {
		const human = "Would you check the notes I sent as a user?";
		const reply = "I checked both revisions.";
		const other = "Try a separate pass.";
		event({ type: "message_end", messageId: "speaker-user", message: { role: "user", timestamp: ++sequence, content: human } });
		event({ type: "message_end", messageId: "speaker-assistant", message: assistant(reply) });
		event({ type: "message_end", messageId: "speaker-agent", message: { role: "user", attribution: "agent", timestamp: ++sequence, content: other } });
		for (const [selector, name, text] of [[".user:not(.agent-authored)", /^User\b/i, human], [".assistant", /^Assistant\b/i, reply], [".agent-authored", /^Agent\b/i, other]] as const) {
			const turn = element(`.transcript > .msg${selector}`);
			const prose = element("p", turn);
			const cue = [...turn.querySelectorAll<HTMLElement>(".sr-only")].find(candidate => name.test(candidate.textContent?.trim() ?? ""));
			check(cue && !cue.closest('[hidden], [aria-hidden="true"]') && cue.checkVisibility(), `Reading order includes the speaker before ${text}`);
			check((cue.compareDocumentPosition(prose) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 && prose.textContent === text, "Speaker precedes the prose in DOM reading order");
			check(cue.tabIndex < 0 && cue.getBoundingClientRect().width <= 1, "Speaker text does not add a tab stop or change the turn layout");
		}
		const search = element<VscodeTextfield>(".find-input");
		search.value = "user";
		try {
			document.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
			await settle();
			equal(element(".find-status").textContent, "1/1", "Only the prose occurrence of user counts, not the speaker cue");
			equal(element(".msg.user p mark.current").textContent, "user", "Find highlights the prose occurrence");
		} finally {
			element('.find-bar [aria-label="Close find"]').click();
			search.value = "";
		}
	});

	run("Markdown prose links have a resting non-color cue and still open on Enter", async () => {
		const url = "https://example.test/engineering-notes";
		event({ type: "message_end", messageId: "resting-link", message: assistant(`Read the [engineering notes](${url}) before continuing.`) });
		const link = element(".msg.assistant .md a");
		equal(link.textContent, "engineering notes", "The fixture uses an ordinary phrase as its link text");
		await browserStep("pointer-away");
		check(!link.matches(":hover, :focus") && getComputedStyle(link).textDecorationLine.includes("underline"), "Prose links must be underlined at rest without relying on hue");
		await tabTo(link);
		checkThemedFocus(link, "Markdown prose link");
		const before = posted.length;
		await browserStep("Enter");
		check(posted.slice(before).some(post => post.type === "openLink" && post.url === url), "The underlined phrase opens the exact HTTPS destination on Enter");
		checkThemedFocus(link, "Markdown prose link after Enter");
	});

	run("production streaming renderer has no uncaught browser errors", () => {
		const errors = Reflect.get(window, "testErrors") as string[];
		equal(errors.length, 0, errors.join("; "));
	});
	const progress = document.documentElement.dataset;
	progress.browserScenarioTotal = String(cases.length);
	progress.browserScenariosCompleted = "0";
	class ScenarioTimeout extends Error {}
	async function withWatchdog(name: string, work: () => void | Promise<void>): Promise<void> {
		progress.browserScenario = name;
		let timer: number | undefined;
		try {
			const { promise: deadline, reject } = Promise.withResolvers<never>();
			// These scenarios await real Chromium input and paint events, so the wall-clock guard is intentional.
			timer = window.setTimeout(() => {
				const input = progress.browserStep ? `; pending native input: ${progress.browserStep}` : "";
				reject(new ScenarioTimeout(`Timed out after ${scenarioTimeoutMs}ms in ${name} (${progress.browserScenariosCompleted}/${cases.length} scenarios completed${input})`));
			}, scenarioTimeoutMs);
			await Promise.race([deadline, Promise.resolve().then(work)]);
		} finally {
			window.clearTimeout(timer);
		}
	}
	await withWatchdog("browser fixture setup", updated);
	delete progress.browserScenario;
	for (const { name, scenario } of cases) {
		try {
			await withWatchdog(name, async () => {
				// Cases share the production runtime, not an accumulated scroll position.
				conversationId = `streaming-scenario-${++sequence}`;
				window.getSelection()?.removeAllRanges();
				document.querySelector<HTMLElement>('.find-bar:not(.hidden) [aria-label="Close find"]')?.click();
				element<VscodeTextfield>(".find-input").value = "";
				resetFixture();
				configureEvidence();
				await scenario();
				await updated();
			});
			results.push({ name });
		} catch (error) {
			results.push({ name, error: error instanceof Error ? error.stack : String(error) });
			// The timed-out work may still be awaiting CDP or a browser event. Do not start another fixture on the same page.
			if (error instanceof ScenarioTimeout) break;
		} finally {
			document.querySelector<HTMLDialogElement>("dialog.lightbox:modal")?.close();
		}
		progress.browserScenariosCompleted = String(results.length);
		delete progress.browserScenario;
	}
	document.getElementById("test-result")!.textContent = JSON.stringify(results);
	document.querySelector(".transcript")?.replaceChildren();
}

/** A small production-renderer surface retained only on explicit acceptance runs. */
function visualFixture(fixture: TranscriptPresentationFixture): void {
	const frames = Reflect.get(window, "testFrames") as Map<number, FrameRequestCallback>;
	function event(ev: Record<string, unknown>): void {
		window.dispatchEvent(new MessageEvent("message", { data: { type: "event", ev } }));
		while (frames.size) { const callbacks = [...frames.values()]; frames.clear(); for (const callback of callbacks) callback(0); }
	}
	fixture.messages.forEach((message, index) => event({ type: "message_end", messageId: `visual-${index}`, message }));
	for (const frame of fixture.subagents) event(frame);
	for (let depth = 0; depth < 7; depth++) {
		const id = `ExplicitDepth${depth}`;
		event({ type: "subagent_lifecycle", payload: { id, status: "completed", ...(depth ? { parentAgentId: `ExplicitDepth${depth - 1}` } : {}), description: `Explicit relationship level ${depth}`, result: { output: "Flat readable width; explicit parent label retains actual ancestry." } } });
	}
	for (const agent of document.querySelectorAll<HTMLDetailsElement>(".subagent")) agent.open = true;
	for (const tool of document.querySelectorAll<HTMLDetailsElement>(".tool")) tool.open = true;
	for (const [name, value] of Object.entries({ "--vscode-font-family": "system-ui, sans-serif", "--vscode-font-size": "13px", "--vscode-editor-background": "#1e1e1e", "--vscode-foreground": "#dddddd", "--vscode-descriptionForeground": "#aaaaaa", "--vscode-textLink-foreground": "#58a6ff", "--vscode-button-background": "#0e639c", "--vscode-button-foreground": "#ffffff", "--vscode-errorForeground": "#f85149", "--vscode-focusBorder": "#58a6ff" })) document.documentElement.style.setProperty(name, value);
	const theme = new URLSearchParams(location.search).get("theme");
	if (theme === "light") {
		document.documentElement.style.setProperty("--vscode-editor-background", "#ffffff");
		document.documentElement.style.setProperty("--vscode-foreground", "#222222");
		document.documentElement.style.setProperty("--vscode-descriptionForeground", "#555555");
	}
	if (new URLSearchParams(location.search).has("narrow")) {
		const app = document.getElementById("app")!;
		app.style.width = "340px"; app.style.maxWidth = "100%";
	}
	const controls = document.createElement("nav");
	controls.setAttribute("aria-label", "Visual acceptance variants");
	for (const [label, query] of [["Dark", ""], ["Light", "?theme=light"], ["Narrow dark", "?narrow=1"], ["Narrow light", "?theme=light&narrow=1"]]) {
		const link = document.createElement("a"); link.href = `visual.html${query}`; link.textContent = label; link.style.marginRight = "16px"; controls.append(link);
	}
	document.body.prepend(controls);
	document.getElementById("app")!.style.height = "calc(100vh - 32px)";
	controls.style.height = "32px"; controls.style.padding = "6px 12px";
	document.getElementById("test-result")?.remove();
}

test("production streaming and nested RpcAgentEvent browser coverage", { timeout: 120_000 }, async t => {
	const executable = chromium();
	const dir = process.env.PRESENTATION_BROWSER_DIR ? path.resolve(process.env.PRESENTATION_BROWSER_DIR) : fs.mkdtempSync(path.join(os.tmpdir(), "omp-streaming-browser-"));
	fs.mkdirSync(dir, { recursive: true });
	if (!process.env.PRESENTATION_BROWSER_DIR) t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	copyBrowserWebview(dir);
	fs.copyFileSync(path.resolve("src/webview/style.css"), path.join(dir, "webview.css"));
	const imageRequests = new Map<string, number>();
	const imagePath = "/pilot-image.png";
	const png = Buffer.from(tinyPng, "base64");
	const imageServer = createServer((request, response) => {
		const route = request.url ?? "";
		if (!route.startsWith(`${imagePath}?`)) { response.writeHead(404).end(); return; }
		imageRequests.set(route, (imageRequests.get(route) ?? 0) + 1);
		response.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "max-age=60" }).end(png);
	}).listen(0, "127.0.0.1");
	t.after(() => {
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		imageServer.close(error => error ? reject(error) : resolve());
		return promise;
	});
	await once(imageServer, "listening");
	const address = imageServer.address();
	assert.ok(address && typeof address !== "string");
	const remoteImageUrl = `http://127.0.0.1:${address.port}${imagePath}`;
	fs.writeFileSync(path.join(dir, "assertions.js"), [
		`(${browserAssertions.toString()})(${JSON.stringify(rpcFrameNames)}, ${JSON.stringify(tinyPng)}, ${JSON.stringify(remoteImageUrl)}, ${scenarioTimeoutMs})`,
		".catch(error => {",
		'  document.getElementById("test-result").textContent = JSON.stringify([{ name: "browser fixture setup", error: error.stack ?? String(error) }]);',
		"});",
		"",
	].join("\n"));
	if (process.env.PRESENTATION_BROWSER_DIR) {
		fs.writeFileSync(path.join(dir, "visual.js"), `(${visualFixture.toString()})(${JSON.stringify(representativeTranscriptFixture())})`);
	}
	const html = [
		"<!doctype html>",
		'<meta charset="utf-8">',
		'<link rel="stylesheet" href="webview.css">',
		'<div id="app"></div><pre id="test-result">PENDING</pre>',
		"<script>",
		"window.testErrors = []; window.testPosted = []; window.addEventListener('error', event => window.testErrors.push(event.message));",
		"window.acquireVsCodeApi = () => ({ postMessage(message) { window.testPosted.push(message); }, getState() {}, setState() {} });",
		"window.testFrames = new Map(); let frameId = 0;",
		"window.testPaint = window.requestAnimationFrame.bind(window);",
		"window.requestAnimationFrame = callback => { const id = ++frameId; window.testFrames.set(id, callback); return id; };",
		"window.cancelAnimationFrame = id => window.testFrames.delete(id);",
		"</script>",
		'<script src="webview.js"></script>',
		'<script src="assertions.js"></script>',
		"",
	].join("\n");
	const file = path.join(dir, "index.html");
	fs.writeFileSync(file, html);
	if (process.env.PRESENTATION_BROWSER_DIR) fs.writeFileSync(path.join(dir, "visual.html"), html.replace('src="assertions.js"', 'src="visual.js"'));
	const page = pathToFileURL(file).href;
	const profile = fs.mkdtempSync(path.join(os.tmpdir(), "omp-streaming-profile-"));
	t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
	const steps: BrowserStep[] = ([
		["Tab", "Tab", "Tab", 9, 0], ["Shift+Tab", "Tab", "Tab", 9, 8], ["Enter", "Enter", "Enter", 13, 0],
		["Space", " ", "Space", 32, 0], ["Escape", "Escape", "Escape", 27, 0], ["Home", "Home", "Home", 36, 0],
	] as const).map(([step, key, code, windowsVirtualKeyCode, modifiers]) => [step, "Input.dispatchKeyEvent", {
		type: key === "Enter" || key === " " ? "keyDown" : "rawKeyDown", key, code, windowsVirtualKeyCode, modifiers,
		...(key === "Enter" || key === " " ? { text: key === "Enter" ? "\r" : " ", unmodifiedText: key === "Enter" ? "\r" : " " } : {}),
	}]);
	steps.push(["pointer-click", async request => {
		const point = await request("Runtime.evaluate", { expression: "document.documentElement.dataset.pointerTarget", returnByValue: true });
		assert.ok(typeof point === "string");
		const [x, y] = JSON.parse(point) as [number, number];
		await request("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
		await request("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
	}]);
	steps.push(["pointer-away", "Input.dispatchMouseEvent", { type: "mouseMoved", x: 0, y: 0 }]);
	steps.push(["selection-drag", async request => {
		const coordinates = await request("Runtime.evaluate", { expression: "document.documentElement.dataset.selectionDrag", returnByValue: true });
		assert.ok(typeof coordinates === "string");
		const [from, to] = JSON.parse(coordinates) as [{ x: number; y: number }, { x: number; y: number }];
		await request("Input.dispatchMouseEvent", { type: "mouseMoved", ...from });
		await request("Input.dispatchMouseEvent", { type: "mousePressed", ...from, button: "left", buttons: 1, clickCount: 1 });
		await request("Input.dispatchMouseEvent", { type: "mouseMoved", ...to, button: "left", buttons: 1 });
		await request("Input.dispatchMouseEvent", { type: "mouseReleased", ...to, button: "left", clickCount: 1 });
	}]);
	steps.push(["selection-wheel", async request => {
		const coordinates = await request("Runtime.evaluate", { expression: "document.documentElement.dataset.selectionWheel", returnByValue: true });
		assert.ok(typeof coordinates === "string");
		const wheel = JSON.parse(coordinates) as { x: number; y: number; deltaY: number };
		await request("Input.dispatchMouseEvent", { type: "mouseWheel", ...wheel, deltaX: 0 });
	}]);
	steps.push(["selection-copy", async request => {
		const origin = await request("Runtime.evaluate", { expression: "location.origin", returnByValue: true });
		assert.equal(origin, "file://", "The native clipboard test runs on its isolated file origin");
		await request("Browser.grantPermissions", { origin, permissions: ["clipboardReadWrite"] });
		const key = { key: "c", code: "KeyC", windowsVirtualKeyCode: 67, modifiers: process.platform === "darwin" ? 4 : 2 };
		await request("Input.dispatchKeyEvent", { type: "rawKeyDown", ...key, commands: ["Copy"] });
		await request("Input.dispatchKeyEvent", { type: "keyUp", ...key });
	}]);
	steps.push(["image-requests", async request => {
		const route = await request("Runtime.evaluate", { expression: "document.documentElement.dataset.imageRequestPath", returnByValue: true });
		assert.ok(typeof route === "string");
		await request("Runtime.evaluate", { expression: `document.documentElement.dataset.imageRequests = ${imageRequests.get(route) ?? 0}` });
	}]);
	const controller = new AbortController();
	const result = readBrowserResult(executable, page, profile, "#test-result", { timeout: 110_000 });
	const driving = driveBrowser(page, profile, steps, controller.signal).catch(error => {
		if (!controller.signal.aborted) throw error;
	});
	const [resultText] = await Promise.all([result.finally(() => controller.abort()), driving]);
	const results = JSON.parse(resultText) as { name: string; error?: string }[];
	assert.ok(results.length > 0, "Browser must report runnable named cases");
	for (const result of results) await t.test(result.name, () => assert.equal(result.error, undefined, result.error));
});
