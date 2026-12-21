// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Requires Chromium: CHROMIUM_BIN=/path/to/chromium TEST_FILTER=webview-events.browser npm run test:unit
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { copyBrowserWebview, driveBrowser, readBrowserResult, type BrowserStep } from "../browser-result";
import type * as Esbuild from "esbuild";
import type { VscodeButton, VscodeRadio, VscodeTextarea, VscodeTextfield } from "@vscode-elements/elements";
import type { ChatTranscriptPage, UiRequest } from "../../src/shared/protocol";
import type { ContextActionsState, DraftAttachments, FileAttachment, StoredDraft, ToolEvidenceSettings } from "../../src/shared/webview";
import type { createSpinner as createSpinnerType, Spinner } from "../../src/webview/spinner";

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

/** Run DOM checks against the real webview and its controls in Chromium. */
async function browserAssertions(createSpinner: typeof createSpinnerType): Promise<void> {
	function browserStep(step: string): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		document.addEventListener("test-browser-step", () => resolve(), { once: true });
		document.documentElement.dataset.browserStep = step;
		return promise;
	}
	async function scrollWithKey(region: HTMLElement, step: "welcome-end" | "welcome-home"): Promise<void> {
		const { promise: scrolled, resolve, reject } = Promise.withResolvers<void>();
		const previous = region.scrollTop;
		const onScrollEnd = () => { if (region.scrollTop !== previous) resolve(); };
		region.addEventListener("scrollend", onScrollEnd);
		// Native keyboard scrolling is asynchronous. Use the actual browser event, with a failure deadline.
		const deadline = window.setTimeout(() => reject(new Error(`${step}: native scroll did not finish`)), 2_000);
		try {
			await Promise.all([browserStep(step), scrolled]);
		} finally {
			window.clearTimeout(deadline);
			region.removeEventListener("scrollend", onScrollEnd);
		}
	}
	const frames = Reflect.get(window, "testFrames") as Map<number, FrameRequestCallback>;
	const posts = Reflect.get(window, "testPosts") as Array<Record<string, unknown>>;
	const errors = Reflect.get(window, "testErrors") as string[];
	const results: Array<{ name: string; error?: string }> = [];
	const bannerSelector = ".transcript img.empty-banner";
	const bannerVisible = () => document.querySelector(bannerSelector)?.checkVisibility() === true;
	const bannerVisibleAtBoot = bannerVisible();
	function check(condition: unknown, message: string): asserts condition {
		if (!condition) throw new Error(message);
	}
	function element<T extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document): T {
		const found = root.querySelector<T>(selector);
		check(found, `Missing ${selector}`);
		return found;
	}
	function sendChooserAction(): VscodeButton {
		return element<VscodeButton>(".busy-send-chooser vscode-button.send-draft");
	}
	function queueDraftRadio(root: ParentNode = document): HTMLInputElement {
		const radio = [...root.querySelectorAll<HTMLInputElement>('fieldset.draft-send-options input[type="radio"]')]
			.find(option => option.labels?.[0]?.textContent?.trim() === "Queue new task");
		check(radio, "Missing the Queue new task radio");
		return radio;
	}
	function idleSendControls() {
		return {
			immediate: element<HTMLInputElement>('fieldset.draft-send-options input[type="radio"]:first-of-type'),
			queue: queueDraftRadio(),
			action: sendChooserAction(),
		};
	}
	async function submitDraft(doc: Document = document): Promise<void> {
		const button = element<VscodeButton>("vscode-button.send", doc);
		await button.updateComplete;
		check(button.checkVisibility() && !button.disabled, "Send was not available");
		button.click();
	}
	function text(selector: string): string { return element(selector).textContent ?? ""; }
	function includes(selector: string, expected: string): void {
		check(text(selector).includes(expected), `${selector} must contain ${JSON.stringify(expected)}; got ${JSON.stringify(text(selector))}`);
	}
	function assertStatus(activity: string, label: string, announcement: string): void {
		const status = element(`.footer [data-activity="${activity}"]`);
		check(status.checkVisibility() && status.textContent === label, `Expected visible status ${label}`);
		check(text(globalAnnouncementSelector) === announcement, `Expected announcement ${announcement}`);
	}
	const globalAnnouncementSelector = '#app > [role="status"][aria-live="polite"].sr-only';
	function assertDivider(rule: HTMLElement, label: string, width: string, lineStyle: string, color: string): void {
		check(rule.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && rule.innerText === label &&
			rule.getAttribute("role") === "separator" && rule.getAttribute("aria-label") === label, `Expected a visible separator labelled ${label}`);
		const probe = document.createElement("span");
		probe.style.color = color;
		rule.append(probe);
		const expectedColor = getComputedStyle(probe).color;
		probe.remove();
		for (const side of ["::before", "::after"]) {
			const style = getComputedStyle(rule, side);
			check(style.borderTopWidth === width && style.borderTopStyle === lineStyle && style.borderTopColor === expectedColor &&
				parseFloat(style.width) > 0, `${label} ${side}: expected ${width} ${lineStyle} ${expectedColor}, got ${style.borderTop}`);
		}
	}
	const coldStatus = text(".footer [data-activity]");
	const coldAnnouncement = text(globalAnnouncementSelector);
	async function updated(): Promise<void> {
		await Promise.all([...document.querySelectorAll<VscodeButton | VscodeTextarea | VscodeTextfield>("vscode-button, vscode-textarea, vscode-textfield")].map(control => control.updateComplete));
		await Promise.resolve();
	}
	function flush(pending = frames): void {
		while (pending.size) {
			const callbacks = [...pending.values()];
			pending.clear();
			for (const callback of callbacks) callback(0);
		}
	}
	function send(message: Record<string, unknown>): void {
		window.dispatchEvent(new MessageEvent("message", { data: message }));
		flush();
	}
	function event(ev: Record<string, unknown>): void { send({ type: "event", ev }); }
	function toolEvidence(settings?: ToolEvidenceSettings): void {
		send({ type: "chatConfig", toolCardsCollapsed: true, sendWhileBusy: "steer", settingDefaults: {}, toolEvidence: settings });
	}
	function ui(method: string, fields: Record<string, unknown> = {}): void {
		event({ type: "extension_ui_request", id: `request-${method}`, method, ...fields });
	}
	const meta = { id: "", cwd: "/project", title: "Root session", status: "idle", pid: 1, socket: "", createdAt: 0, updatedAt: 0, changedFiles: 0 };
	const baseState = { model: { provider: "test", id: "original", name: "Original model", thinkingDefaultLevel: "medium" }, thinkingLevel: "medium", isStreaming: false };
	let caseNumber = 0;
	let currentId = "";
	function init(runtimeEvents: Array<Record<string, unknown>> = [], extra: Record<string, unknown> = {}, contextSessionId: string | null = currentId): void {
		// Match ChatPanel.sendInit: context is delivered before the session snapshot.
		if (contextSessionId !== null) send({ type: "composerContext", context: { sessionId: contextSessionId, generation: caseNumber } });
		send({ type: "init", meta: { ...meta, id: currentId }, conversationId: currentId, state: baseState, commands: [], messages: [], inflight: null, runningTools: [], pendingUi: [], presentation: { statuses: {}, widgets: {} }, subagents: [], changes: [], diffGeneration: 0, inlineDiffSources: [], connected: true, home: "/home/test", queue: null, runtimeEvents, ...extra });
	}
	function draft(value: string): void {
		const input = element<VscodeTextarea>("vscode-textarea.input");
		input.wrappedElement.value = value;
		input.wrappedElement.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true }));
		flush();
	}
	function rows(): number { return document.querySelectorAll(".transcript > :is(.msg, .note, .notice, .subagent, .sa-entry, .side-q, .command-output, .pilot-voice, .pilot-question, .compaction-summary)").length; }
	function noSubmission(): void {
		check(!posts.some(post => post.type === "prompt"), "Draft-only activity submitted a prompt");
	}
	function waitForPromptCount(count: number): Promise<void> {
		if (posts.filter(post => post.type === "prompt").length >= count) return Promise.resolve();
		const { promise, resolve } = Promise.withResolvers<void>();
		const status = element(".prompt-status");
		const observer = new MutationObserver(() => {
			if (posts.filter(post => post.type === "prompt").length >= count) { observer.disconnect(); resolve(); }
		});
		observer.observe(status, { childList: true, characterData: true, subtree: true });
		return promise;
	}
	const readyDivider = ".transcript > .divider-ready";
	const contextColor = "color-mix(in srgb, var(--vscode-charts-orange) 50%, transparent)";
	function assertReadyDivider(): void {
		const rule = element(readyDivider);
		const lineColor = getComputedStyle(rule).getPropertyValue("--divider-color").trim();
		assertDivider(rule, "Ready", "2px", "solid", lineColor);
		check(rule === element(".transcript").lastElementChild && document.querySelectorAll(readyDivider).length === 1, "Ready must be the sole Ready divider at the transcript tail");
	}
	const vscodeThemes = [
		{ name: "Light 2026", className: "vscode-light", colors: { foreground: "#202020", input: "#202020", editor: "#202020", editorBg: "#FFFFFF", sidebarBg: "#FAFAFD", widgetBg: "#FAFAFD", widgetFg: "#202020", inputBg: "#FFFFFF", menuBg: "#FAFAFD", menuFg: "#202020", selectedFg: "#202020", selectedBg: "#0069CC1A", orange: "#d18616", success: "#73c991", warning: "#BF8803", border: "#E4E5E6" } },
		{ name: "Dark 2026", className: "vscode-dark", colors: { foreground: "#bfbfbf", input: "#BBBEBF", editor: "#BBBEBF", editorBg: "#121314", sidebarBg: "#191A1B", widgetBg: "#202122", widgetFg: "#bfbfbf", inputBg: "#191A1B", menuBg: "#202122", menuFg: "#bfbfbf", selectedFg: "#bfbfbf", selectedBg: "#3994BC26", orange: "#CD861A", success: "#73c991", warning: "#E5BA7D", border: "#2A2B2C" } },
		{ name: "High Contrast Light", className: "vscode-high-contrast-light", colors: { foreground: "#292929", input: "#292929", editor: "#292929", editorBg: "#FFFFFF", sidebarBg: "#FFFFFF", widgetBg: "#FFFFFF", widgetFg: "#292929", inputBg: "#FFFFFF", menuBg: "#FFFFFF", menuFg: "#292929", selectedFg: "#292929", selectedBg: "#0F4A851A", orange: "#d18616", success: "#007100", warning: "#895503", border: "#0F4A85" } },
		{ name: "High Contrast Dark", className: "vscode-high-contrast", colors: { foreground: "#FFFFFF", input: "#FFFFFF", editor: "#FFFFFF", editorBg: "#000000", sidebarBg: "#000000", widgetBg: "#0C141F", widgetFg: "#FFFFFF", inputBg: "#000000", menuBg: "#000000", menuFg: "#FFFFFF", selectedFg: "#FFFFFF", selectedBg: "#000000", orange: "#CD861A", success: "#73c991", warning: "#FFD370", border: "#6FC3DF" } },
	] as const;
	function applyTheme(doc: Document, theme: typeof vscodeThemes[number]): void {
		doc.body.className = theme.className;
		const style = doc.documentElement.style;
		for (const [name, value] of Object.entries({
			"--vscode-foreground": theme.colors.foreground, "--vscode-input-foreground": theme.colors.input,
			"--vscode-editor-foreground": theme.colors.editor, "--vscode-editor-background": theme.colors.editorBg,
			"--vscode-sideBar-background": theme.colors.sidebarBg, "--vscode-editorWidget-background": theme.colors.widgetBg,
			"--vscode-editorWidget-foreground": theme.colors.widgetFg, "--vscode-input-background": theme.colors.inputBg,
			"--vscode-menu-background": theme.colors.menuBg, "--vscode-menu-foreground": theme.colors.menuFg,
			"--vscode-charts-orange": theme.colors.orange,
			"--vscode-editorWarning-foreground": theme.colors.warning, "--vscode-testing-iconPassed": theme.colors.success,
			"--vscode-menu-selectionBackground": theme.colors.selectedBg, "--vscode-menu-selectionForeground": theme.colors.selectedFg,
			"--vscode-panel-border": theme.colors.border,
		})) style.setProperty(name, value);
		if (theme.className.startsWith("vscode-high-contrast")) style.setProperty("--vscode-contrastBorder", theme.colors.border);
		else style.removeProperty("--vscode-contrastBorder");
	}
	function rgb(value: string): [number, number, number, number] {
		const mixed = /^color\(srgb ([\d.]+) ([\d.]+) ([\d.]+)\)$/.exec(value);
		if (mixed) return [Number(mixed[1]) * 255, Number(mixed[2]) * 255, Number(mixed[3]) * 255, 1];
		const match = value.match(/^rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)$/);
		check(match, `Expected a rendered RGB color, got ${value}`);
		return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] === undefined ? 1 : Number(match[4])];
	}
	function compositeColor(value: string, background: [number, number, number]): [number, number, number] {
		const color = rgb(value);
		return background.map((channel, index) => color[index]! * color[3] + channel * (1 - color[3])) as [number, number, number];
	}
	function effectiveBackground(node: HTMLElement): [number, number, number] {
		const ancestors: HTMLElement[] = [];
		for (let current: HTMLElement | null = node; current; current = current.parentElement) ancestors.push(current);
		return ancestors.reverse().reduce<[number, number, number]>((background, ancestor) => compositeColor(getComputedStyle(ancestor).backgroundColor, background), [255, 255, 255]);
	}
	function contrastRatio(color: string, background: [number, number, number]): number {
		const luminance = (channels: number[]) => channels.map(channel => channel / 255).map(channel => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4).reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index]!, 0);
		const values = [luminance(compositeColor(color, background)), luminance(background)].sort((a, b) => b - a);
		return (values[0]! + 0.05) / (values[1]! + 0.05);
	}
	function contrast(node: HTMLElement, surface?: HTMLElement): number {
		const background = effectiveBackground(node);
		return contrastRatio(getComputedStyle(node).color, surface ? compositeColor(getComputedStyle(surface).backgroundColor, background) : background);
	}
	const cases: Array<{ name: string; body: () => void | Promise<void>; initialize: boolean }> = [];
	function run(name: string, body: () => void | Promise<void>, initialize = true): void { cases.push({ name, body, initialize }); }
	const complete = `BEGIN ${"complete output ".repeat(12_000)} END`;

	function createChatFrame(): { frame: HTMLIFrameElement; loaded: Promise<void> } {
		const frame = document.createElement("iframe");
		frame.srcdoc = [
			"<!doctype html>",
			'<link rel="stylesheet" href="webview.css">',
			'<body data-empty-banner="pilot-banner.svg" data-pilot-version="1.2.3">',
			'<div id="app"></div>',
			`<script>${element<HTMLScriptElement>("script:not([src])").textContent}</script>`,
			'<script src="webview.js"></script>',
			"</body>",
		].join("\n");
		const { promise: loaded, resolve: onLoad } = Promise.withResolvers<void>();
		frame.addEventListener("load", () => onLoad(), { once: true });
		return { frame, loaded };
	}
	async function shortChat(body: (doc: Document, sendToChat: typeof send, chatPosts: typeof posts) => void | Promise<void>, height = 340, width = 320): Promise<void> {
		const { frame, loaded } = createChatFrame();
		frame.width = String(width);
		frame.height = String(height);
		frame.style.border = "0";
		// Keep the panel inside the outer viewport for real hit testing.
		frame.style.position = "fixed";
		frame.style.inset = "0 auto auto 0";
		document.body.append(frame);
		try {
			await loaded;
			const chatWindow = frame.contentWindow!;
			const chatFrames = Reflect.get(chatWindow, "testFrames") as typeof frames;
			const chatPosts = Reflect.get(chatWindow, "testPosts") as typeof posts;
			const chatErrors = Reflect.get(chatWindow, "testErrors") as typeof errors;
			const theme = chatWindow.document.documentElement.style;
			theme.setProperty("--vscode-font-family", "system-ui, sans-serif");
			theme.setProperty("--vscode-font-size", "13px");
			function sendToChat(data: Record<string, unknown>): void {
				chatWindow.dispatchEvent(new MessageEvent("message", { data }));
				flush(chatFrames);
			}
			sendToChat({ type: "composerContext", context: { sessionId: currentId, generation: caseNumber } });
			sendToChat({
				type: "init", meta: { ...meta, id: currentId }, conversationId: currentId, state: baseState,
				commands: [], messages: [], inflight: null, runningTools: [], pendingUi: [],
				presentation: { statuses: {}, widgets: {} }, subagents: [], changes: [], diffGeneration: 0,
				inlineDiffSources: [], connected: true, home: "/home/test", queue: null,
			});
			await element<VscodeTextarea>(".input", chatWindow.document).updateComplete;
			await body(chatWindow.document, sendToChat, chatPosts);
			check(chatErrors.length === 0, `Short panel production errors: ${chatErrors.join("; ")}`);
		} finally {
			frame.remove();
		}
	}
	function isHit(node: HTMLElement, bounds = node.getBoundingClientRect()): boolean {
		return bounds.width > 0 && bounds.height > 0 && node.contains(node.ownerDocument.elementFromPoint(
			bounds.left + bounds.width / 2, bounds.top + bounds.height / 2,
		));
	}
	function boxDetails(node: HTMLElement): string {
		const { left, top, width, height } = node.getBoundingClientRect();
		const hit = node.ownerDocument.elementFromPoint(left + width / 2, top + height / 2);
		return `${node.localName}.${node.className} rect=[${left}, ${top}, ${width}, ${height}] center=${hit?.localName ?? "none"}.${hit?.getAttribute("class") ?? ""}`;
	}
	function readEnding(scrollport: HTMLElement, content: HTMLElement, ending: string): void {
		const walker = content.ownerDocument.createTreeWalker(content, NodeFilter.SHOW_TEXT);
		let node = walker.nextNode();
		while (node && !node.textContent?.includes(ending)) node = walker.nextNode();
		check(node?.textContent, `Missing text ending: ${ending}`);
		const offset = node.textContent.indexOf(ending);
		const range = content.ownerDocument.createRange();
		range.setStart(node, offset);
		range.setEnd(node, offset + ending.length);
		const clip = scrollport.getBoundingClientRect();
		scrollport.scrollTop += range.getBoundingClientRect().top - clip.top - 8;
		const lines = [...range.getClientRects()];
		check(lines.length > 0 && lines.every(line => line.left >= clip.left && line.right <= clip.right &&
			line.top >= clip.top && line.bottom <= clip.bottom && isHit(content, line)), `Vertical scrolling did not reveal the full ending: ${ending}`);
	}
	function pauseShortTranscript(doc: Document, sendToChat: typeof send): HTMLElement {
		const history = Array.from({ length: 28 }, (_, i) => `Retained conversation paragraph ${i + 1}.`).join("\n\n");
		sendToChat({ type: "event", ev: { type: "message_end", messageId: "short-panel-history", message: { role: "assistant", content: [{ type: "text", text: history }] } } });
		element('button[aria-label="Follow output"][aria-pressed="true"]', doc).click();
		const transcript = element(".transcript", doc);
		transcript.scrollTop = 42;
		transcript.dispatchEvent(new Event("scroll"));
		check(transcript.scrollTop > 0, "The short panel fixture did not have scrollable history");
		return transcript;
	}
	run("Find Next and Previous reveal unobscured hits in a short narrow editor split", () => shortChat(async (doc, sendToChat) => {
		const chatWindow = doc.defaultView!;
		const chatFrames = Reflect.get(chatWindow, "testFrames") as typeof frames;
		const renderFrame = Reflect.get(chatWindow, "testNativeRequestAnimationFrame") as typeof requestAnimationFrame;
		const history = Array.from({ length: 28 }, (_, i) => i === 6 || i === 14 || i === 22 ? `Milestone ${i}` : `Retained paragraph ${i}`).join("\n\n");
		sendToChat({ type: "event", ev: { type: "message_end", messageId: "short-find-history", message: { role: "assistant", content: history } } });
		const transcript = element(".transcript", doc);
		const field = element<VscodeTextfield>(".find-input", doc);
		field.value = "Milestone";
		doc.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true }));
		for (let i = 0; i < 10 && !doc.querySelector("mark.current"); i++) {
			const { promise, resolve } = Promise.withResolvers<void>();
			renderFrame(() => resolve());
			await promise;
			flush(chatFrames);
		}
		check(transcript.scrollHeight > transcript.clientHeight, "The short split must retain vertical transcript scrolling");
		const initial = element<HTMLElement>("mark.current", doc).parentElement?.textContent;
		for (const action of ["Next match", "Previous match"]) {
			const button = element<VscodeButton>(`[aria-label="${action}"]`, doc);
			await button.updateComplete;
			button.click();
			const { promise, resolve } = Promise.withResolvers<void>();
			renderFrame(() => resolve());
			await promise;
			flush(chatFrames);
			const hit = element("mark.current", doc);
			const mark = hit.getBoundingClientRect();
			const scrollport = transcript.getBoundingClientRect();
			check(mark.top >= scrollport.top && mark.bottom <= scrollport.bottom && isHit(hit, mark), `${action} left the current hit clipped or covered by Find`);
			check((hit.parentElement?.textContent === initial) === (action === "Previous match"), `${action} did not navigate to the intended hit`);
		}
	}, 300), false);


	// This case initializes its own iframe, leaving the main webview cold for the next case.
	run("expanded inline Questions and concurrent confirm preserve readable transcript and a multiline draft in a short split", () => shortChat(async (doc, sendToChat, chatPosts) => {
		const transcript = pauseShortTranscript(doc, sendToChat);
		sendToChat({ type: "meta", meta: { ...meta, id: currentId, status: "working", permissionMode: "auto", permissionState: { status: "ready" } } });
		sendToChat({ type: "state", state: { ...baseState, isStreaming: true } });
		sendToChat({ type: "event", ev: { type: "agent_start" } });
		const input = element<VscodeTextarea>(".input", doc);
		const unsent = Array.from({ length: 14 }, (_, i) => `Keep draft line ${i + 1} intact.`).join("\n");
		input.wrappedElement.value = unsent;
		input.wrappedElement.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true }));
		await input.updateComplete;
		const ask = {
			type: "extension_ui_request",
			id: "short-split-review", method: "ask", title: "Accept this configuration?", questions: [{
				id: "scope", question: "Review the reported configuration and compare it with retained conversation before approving.",
				options: Array.from({ length: 10 }, (_, index) => ({ label: `Scope ${index + 1}`, description: "Review current changes and keep the exact text of every retained response visible while the questions remain open.".repeat(3) })),
			}],
		} satisfies UiRequest;
		const confirmation = {
			type: "extension_ui_request",
			id: "short-split-confirm", method: "confirm", title: "Approve the reviewed result?",
			message: "The confirmation request is concurrent with Questions. Keep its controls reachable while reviewing the real conversation. ".repeat(12),
		} satisfies UiRequest;
		sendToChat({ type: "dialogs", requests: [ask, confirmation] });
		const toggle = element<VscodeButton>(".question-toggle", doc);
		toggle.click();
		const askDialog = element(`[data-request-id="${ask.id}"]`, doc);
		const confirmDialog = element(`[data-request-id="${confirmation.id}"]`, doc);
		const questionScrollport = element(".question-panel", doc);
		const dialogScrollport = element(".dialogs", doc);
		check(toggle.getAttribute("aria-expanded") === "true" && askDialog.checkVisibility() && questionScrollport.clientHeight > 0 && questionScrollport.scrollHeight > questionScrollport.clientHeight,
			"Short Questions did not open an independently scrollable inline ask");
		check(confirmDialog.checkVisibility() && dialogScrollport.clientHeight > 0 && dialogScrollport.scrollHeight > dialogScrollport.clientHeight,
			"The concurrent confirm controls did not remain visible in their own scrollport");
		const stop = element<VscodeButton>(".stop", doc);
		const delivery = element<VscodeButton>(".send", doc);
		await Promise.all([stop.updateComplete, delivery.updateComplete]);
		check(stop.checkVisibility() && !stop.disabled && delivery.checkVisibility() && !delivery.disabled,
			"The expanded dialogs did not retain Stop and the policy-ready delivery control for the busy turn");
		check(input.checkVisibility() && input.value === unsent && input.wrappedElement.clientHeight > 0 && input.wrappedElement.scrollHeight > input.wrappedElement.clientHeight,
			"The multiline draft was not visible at the short-viewport limit");

		transcript.focus();
		const history = element(".msg.assistant", doc);
		readEnding(transcript, history, "Retained conversation paragraph 1.");
		const first = transcript.scrollTop;
		readEnding(transcript, history, "Retained conversation paragraph 28.");
		check(transcript.scrollTop > first && doc.activeElement === transcript && toggle.getAttribute("aria-expanded") === "true" && askDialog.checkVisibility(),
			"Reading the retained transcript did not keep inline Questions expanded and keyboard focus in Conversation");
		delivery.scrollIntoView({ block: "nearest" });
		check(isHit(stop) && isHit(delivery) && isHit(input), "Scrolling the short split did not expose the busy composer controls and draft");

		const choice = element<VscodeRadio>(".question .option:first-child", askDialog);
		await choice.updateComplete;
		choice.scrollIntoView({ block: "nearest" });
		choice.click();
		await choice.updateComplete;
		check(isHit(choice) && choice.checked, "The first inline selection was not visible, checked, or pointer-reachable");
		const answer = element<VscodeButton>(".dactions vscode-button:first-child", askDialog);
		await answer.updateComplete;
		answer.scrollIntoView({ block: "nearest" });
		check(answer.textContent === "Accept answer" && isHit(answer), "Scrolling inline Questions did not expose its answer control");
		answer.click();
		const confirmYes = element<VscodeButton>(".dactions vscode-button:first-child", confirmDialog);
		await confirmYes.updateComplete;
		confirmYes.scrollIntoView({ block: "nearest" });
		check(confirmYes.textContent === "Yes" && isHit(confirmYes), "Scrolling concurrent confirmations did not expose their live Yes control");
		confirmYes.click();
		const responses = chatPosts.filter(post => post.type === "uiResponse").map(({ res }) => {
			check(typeof res === "object" && res !== null && "id" in res && typeof res.id === "string", "Invalid posted UI response");
			return res;
		});
		check(responses.length === 2 && JSON.stringify(responses.find(res => res.id === ask.id)) === JSON.stringify({ id: ask.id, answers: [{ id: "scope", selectedOptions: ["Scope 1"] }] }) &&
			JSON.stringify(responses.find(res => res.id === confirmation.id)) === JSON.stringify({ id: confirmation.id, confirmed: true }),
			"Answering inline Questions and the concurrent confirm did not send exactly their selected responses");
		sendToChat({ type: "uiResolved", id: ask.id });
		sendToChat({ type: "uiResolved", id: confirmation.id });
		check(input.value === unsent && input.wrappedElement.value === unsent && !chatPosts.some(post => post.type === "prompt"),
			"Answering or resolving the concurrent requests changed or submitted the multiline draft");
	}, 500), false);
	// Run before any initial snapshot so restoration also covers a brand-new webview runtime.
	run("first snapshot preserves a pause after reopening and restores the saved draft", async () => {
		const restoredId = currentId;
		Reflect.set(window, "testSavedState", { sessionId: restoredId, composerDrafts: { [restoredId]: { text: "Saved before window reload", selectedBusySendAction: "followUp" } } });
		event({ type: "ready" }); // Live events can reach the webview before its first snapshot.
		send({ type: "followOutput", id: "explicit-open" });
		const follow = element<HTMLButtonElement>('button[aria-label="Follow output"]');
		follow.click();
		check(follow.getAttribute("aria-pressed") === "false", "Could not pause while the transcript loaded");
		init([], { meta: { ...meta, id: currentId, permissionState: { status: "ready" } } });
		check(follow.getAttribute("aria-pressed") === "false", "The snapshot undid the user's pause");
		check(element<VscodeTextarea>(".input").value === "Saved before window reload", "Reload did not restore the session draft");
		await updated();
		check(!element<VscodeButton>(".send").disabled, "Restored session lost its admission context during init");
		await submitDraft();
		let prompt = posts.find(post => post.type === "prompt");
		check(prompt?.text === "Saved before window reload" && JSON.stringify(prompt.context) === JSON.stringify({ sessionId: restoredId, generation: caseNumber }), "Restored draft did not use the host-issued context");
		check(element<VscodeTextarea>(".input").value === "Saved before window reload", "Submission cleared the draft before admission");
		element<VscodeTextarea>(".input").wrappedElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, composed: true, cancelable: true }));
		check(posts.filter(post => post.type === "prompt").length === 1, "Pending admission allowed a duplicate send");
		send({ type: "promptResult", requestId: prompt.requestId, accepted: true });
		check(element<VscodeTextarea>(".input").value === "", "Accepted restored draft was not cleared");
		draft("Keep the restored session separate");
		currentId = `${restoredId}-another`;
		init([], { meta: { ...meta, id: currentId, permissionState: { status: "ready" } } });
		check(element<VscodeTextarea>(".input").value === "", "Another session inherited the restored draft");
		draft("Send from another already-open session");
		await submitDraft();
		prompt = posts.filter(post => post.type === "prompt").at(-1);
		check(prompt?.text === "Send from another already-open session" && JSON.stringify(prompt.context) === JSON.stringify({ sessionId: currentId, generation: caseNumber }), "Another session lost or reused the previous admission context");
		send({ type: "promptResult", requestId: prompt.requestId, accepted: true });
		currentId = restoredId;
		init([], { meta: { ...meta, id: currentId, permissionState: { status: "ready" } } });
		check(element<VscodeTextarea>(".input").value === "Keep the restored session separate", "Session switching overwrote the restored draft");
	}, false);
	run("a wide sent table scrolls to its last column without panning Conversation", () => shortChat((doc, sendToChat) => {
		const columns = Array.from({ length: 32 }, (_, i) => `Column ${i + 1}`);
		const tableSource = [
			`| ${columns.join(" | ")} |`,
			`| ${columns.map(() => "---").join(" | ")} |`,
			`| ${columns.map((_, i) => `Result ${i + 1}`).join(" | ")} |`,
		].join("\n");
		sendToChat({ type: "event", ev: { type: "message_end", messageId: "sent-table", message: { role: "user", content: [{ type: "text", text: tableSource }] } } });
		const transcript = element(".transcript", doc);
		const table = element<HTMLTableElement>(".msg.user table", doc);
		const last = element("tbody td:last-child", table);
		const clip = table.getBoundingClientRect();
		const pageLeft = transcript.scrollLeft;
		check(last.textContent === "Result 32" && last.getBoundingClientRect().right > clip.right && table.scrollWidth > table.clientWidth,
			"The sent table did not have a final column beyond its visible width");
		table.scrollLeft = table.scrollWidth;
		const lastBounds = last.getBoundingClientRect();
		check(table.scrollLeft > 0 && lastBounds.left >= clip.left && lastBounds.right <= clip.left + table.clientWidth + 1 && isHit(last, lastBounds),
			"Scrolling the sent table did not reveal the final column");
		check(transcript.scrollLeft === pageLeft && transcript.scrollWidth <= transcript.clientWidth + 1,
			"The sent table widened or panned Conversation");
	}, 500));
	run("sent and delivered Markdown links keep their theme color, resting underline and keyboard focus", async () => {
		const url = "https://example.test/guide";
		const deliveredUrl = "https://example.test/findings";
		const id = "WorkerDeliveryLink";
		init([], { messages: [{ role: "user", content: [{ type: "text", text: `Read the [release guide](${url}) before deploying.` }] }] });
		event({ type: "subagent_lifecycle", payload: { id, status: "started" } });
		event({ type: "subagent_progress", payload: { id, progress: { id, status: "completed" }, result: { output: `Read the [review findings](${deliveredUrl}).` } } });
		const delivered = element(`.task-output-card[data-agent-id="${id}"]`);
		check(element(".sa-entry-label", delivered).textContent?.includes("Final output"), "The child link did not reach delivered Final output");
		const links = [
			[element(".msg.user .ext-link"), "release guide", url],
			[element(".sa-entry-content .ext-link", delivered), "review findings", deliveredUrl],
		] as const;
		for (const [index, [link, label, href]] of links.entries()) {
			check(link.textContent === label && document.activeElement !== link && !link.matches(":hover") &&
				getComputedStyle(link).textDecorationLine === "underline" && getComputedStyle(link).color === "rgb(71, 139, 206)",
				`The ${label} link lacked its resting underline or lost the theme link color`);
			link.focus();
			await browserStep("keyboard-enter");
			check(document.activeElement === link && getComputedStyle(link).outlineColor === "rgb(97, 167, 240)" && getComputedStyle(link).outlineWidth === "2px",
				`Keyboard activation lost ${label}'s focus or its themed outline`);
			const opened = posts.filter(post => post.type === "openLink");
			check(opened.length === index + 1 && opened[index]?.url === href, `Enter did not open the exact ${label} link once`);
		}
	});
	run("a live burst yields to input without letting later output overtake it", () => {
		const dispatch = (data: Record<string, unknown>) => window.dispatchEvent(new MessageEvent("message", { data }));
		const notice = (message: string) => ({ type: "notice", message });
		const events = Array.from({ length: 256 }, (_, index) => notice(`Live burst ${index}`));
		const last = events.at(-1)!.message;
		const originalNow = performance.now;
		let now = originalNow.call(performance);
		try {
			performance.now = () => ++now;
			dispatch({ type: "events", events });
			dispatch({ type: "event", ev: notice("After live burst") });
			const pending = [...frames.values()];
			frames.clear();
			for (const paint of pending) paint(0);
			includes(".transcript", "Live burst 0");
		} finally {
			performance.now = originalNow;
		}
		check(!text(".transcript").includes(last) && !text(".transcript").includes("After live burst"), "Live batch monopolized its message callback or reordered later output");
		draft("Input while the event queue drains");
		check(element<VscodeTextarea>("vscode-textarea.input").wrappedElement.value === "Input while the event queue drains", "Draft input was lost");
		const transcript = text(".transcript");
		check(transcript.indexOf(last) !== -1 && transcript.indexOf("After live burst") > transcript.indexOf(last), "Live batch did not drain in order");
	});
	run("active task disclosure stays pinned and scrolls to the last named task", () => {
		const bar = element<HTMLDetailsElement>(".active-tasks");
		check(bar.hidden, "An idle session showed a background task bar");
		const startedAt = Date.now() - 12_000;
		const queueTask = { id: "parent", title: "Recheck the docs", status: "running", startedAt };
		const pending = { id: "next", title: "Pending queue work", status: "pending" };
		const queue = (...tasks: Record<string, unknown>[]): void => send({ type: "queue", queue: { tasks, autoRun: true } });
		queue(queueTask, pending);
		for (let i = 1; i <= 5; i++) event({ type: "subagent_lifecycle", payload: { id: `worker-${i}`, status: "started", description: `Review section ${i}` } });
		event({ type: "subagent_event", payload: { id: "worker-1", event: { type: "message_update", messageId: "thinking", assistantMessageEvent: { type: "thinking_delta" }, message: { role: "assistant", content: [{ type: "thinking", thinking: "Checking the reference links" }] } } } });
		check(!bar.hidden && !bar.open, "Live tasks did not show a collapsed bar");
		check(text(".active-task-count") === "6 running", "The summary did not count running tasks");
		const preview = element(".active-task-preview");
		check(preview.checkVisibility() && preview.textContent === queueTask.title, "The collapsed summary did not show the queue task name");
		element(".active-tasks > summary").click();
		check(bar.open && !preview.checkVisibility(), "Opening the task list did not replace the collapsed preview");
		const list = element(".active-task-list");
		check(list.children.length === 6 && !list.textContent?.includes(pending.title), "The expanded list was not limited to running tasks");
		check(list.clientHeight <= Math.ceil(Math.min(176, innerHeight * 0.3)) && list.scrollHeight > list.clientHeight, "The expanded strip did not cap the scrollable list height");
		const child = list.children[1];
		check(child.querySelector(".active-task-name")?.textContent === "worker-1"
			&& child.querySelector(".active-task-brief")?.textContent === "Review section 1"
			&& child.querySelector(".active-task-activity")?.textContent === "Checking the reference links",
		"The child row did not distinguish its name, brief, and streamed thinking");
		queue(queueTask, pending);
		check(/^\d+s$/.test(element(".active-task-elapsed").textContent ?? ""), "The running queue task did not show elapsed time");
		const transcript = element(".transcript");
		const top = bar.getBoundingClientRect().top;
		list.scrollTop = list.scrollHeight;
		check(list.scrollTop > 0 && bar.getBoundingClientRect().top === top && bar.getBoundingClientRect().bottom <= transcript.getBoundingClientRect().top, "The expanded list did not scroll independently above the transcript");
		const last = list.lastElementChild!;
		check(last.querySelector(".active-task-name")?.textContent === "worker-5"
			&& last.getBoundingClientRect().bottom <= list.getBoundingClientRect().bottom + 1,
		"Scrolling did not reveal the last running task");
		for (let i = 1; i <= 5; i++) event({ type: "subagent_lifecycle", payload: { id: `worker-${i}`, status: "completed" } });
		check(bar.open && Number(list.children.length) === 1, "Finished subagents stayed listed or collapsed the remaining task");
		queue({ ...queueTask, status: "done" }, pending);
		check(bar.hidden, "The bar stayed visible with only pending and finished tasks");
	});
	run("queued work and two child tasks keep independent live thinking in the pinned strip", () => {
		const queued = { id: "running-queue", title: "Check the documentation", status: "running", startedAt: Date.now() - 10_000 };
		send({ type: "queue", queue: { tasks: [queued], autoRun: true } });
		send({ type: "state", state: { ...baseState, isStreaming: true } });
		event({ type: "agent_start" });
		for (const id of ["LinksWorker", "ExamplesWorker"]) event({ type: "subagent_lifecycle", payload: { id, status: "started" } });
		element(".active-tasks > summary").click();
		const taskRows = Array.from(document.querySelectorAll<HTMLElement>(".active-task-list > li"));
		const [root, links, examples] = [queued.title, "LinksWorker", "ExamplesWorker"].map(title => taskRows.find(row => row.querySelector(".active-task-name")?.textContent === title));
		check(root && links && examples && taskRows.length === 3, "Expected distinct queue and child task rows");
		const thinking = (summary: string) => ({ type: "message_update", messageId: "thinking", assistantMessageEvent: { type: "thinking_delta" }, message: { role: "assistant", content: [{ type: "thinking", thinking: summary, summary: true }] } });
		event(thinking("Reviewing the documentation"));
		event({ type: "subagent_event", payload: { id: "LinksWorker", event: thinking("Verifying reference URLs") } });
		event({ type: "subagent_event", payload: { id: "ExamplesWorker", event: thinking("Checking example commands") } });
		for (const [row, summary] of [[root, "Reviewing the documentation"], [links, "Verifying reference URLs"], [examples, "Checking example commands"]] as const) {
			check(row.isConnected && row.querySelector(".active-task-activity")?.textContent === summary, `Pinned row lost its own thinking: ${summary}`);
			check(row.querySelector(".active-task-elapsed")?.textContent?.trim(), "Pinned row did not show elapsed time");
		}
		check(!root.textContent?.includes("Verifying reference URLs") && !links.textContent?.includes("Checking example commands") && !examples.textContent?.includes("Reviewing the documentation"), "Thinking leaked into another task row");
		const checkActivity = (expected: string): void => {
			check(root.isConnected && root.querySelector(".active-task-activity")?.textContent === expected, `The same running queue row did not show ${expected}`);
			check(links.isConnected && examples.isConnected && links.querySelector(".active-task-activity")?.textContent === "Verifying reference URLs" &&
				examples.querySelector(".active-task-activity")?.textContent === "Checking example commands", "Root activity changed a neighboring row");
		};
		event({ type: "message_update", messageId: "thinking", message: { role: "assistant", content: [{ type: "text", text: "I found the reference list." }] } });
		includes(".transcript > .msg.assistant", "I found the reference list.");
		checkActivity("Reviewing the documentation");
		event({ type: "tool_execution_start", toolCallId: "read-links", toolName: "read", args: { path: "links.md" }, intent: "Reading link references" });
		checkActivity("Reading link references");
		send({ type: "state", state: { ...baseState, isStreaming: true, isCompacting: true } });
		event({ type: "auto_compaction_start", reason: "threshold", action: "snapcompact" });
		checkActivity("Compacting…");
		event({ type: "auto_compaction_end", aborted: false, willRetry: false });
		checkActivity("Reading link references");
		event({ type: "tool_execution_end", toolCallId: "read-links", toolName: "read", result: { content: [{ type: "text", text: "Reference links" }] } });
		checkActivity("Reviewing the documentation");
		event({ type: "subagent_lifecycle", payload: { id: "LinksWorker", status: "completed" } });
		check(!links.isConnected && root.isConnected && examples.isConnected, "One child finishing removed unrelated running tasks");
	});

	run("expanded running task text can be read by scrolling only the focused task list", () => shortChat((doc, sendToChat) => {
		const transcript = pauseShortTranscript(doc, sendToChat);
		const transcriptTop = transcript.scrollTop;
		const title = `Review ${"documentation".repeat(32)}`;
		const brief = `Inspect ${"reference".repeat(42)}BriefEnd`;
		const activity = `Compare ${"destination".repeat(42)}ActivityEnd`;
		sendToChat({ type: "queue", queue: { tasks: [{ id: "parent", status: "running", title }], autoRun: true } });
		sendToChat({ type: "event", ev: { type: "subagent_lifecycle", payload: { id: "LinksWorker", status: "started", description: brief } } });
		sendToChat({ type: "event", ev: { type: "subagent_event", payload: { id: "LinksWorker", event: { type: "tool_execution_start", toolCallId: "check-links", toolName: "read", intent: activity } } } });
		const bar = element<HTMLDetailsElement>(".active-tasks", doc);
		const preview = element(".active-task-preview", bar);
		check(!bar.open && preview.textContent === title && preview.scrollWidth > preview.clientWidth && getComputedStyle(preview).textOverflow === "ellipsis", "The long collapsed task title was not kept compact");
		const summary = element("summary", bar);
		summary.focus();
		check(doc.activeElement === summary, "The running task disclosure could not take keyboard focus");
		summary.click();
		const list = element(".active-task-list", bar);
		list.focus();
		check(bar.open && doc.activeElement === list && list.tabIndex >= 0 && list.scrollHeight > list.clientHeight, "The open task list did not expose a focusable local scrollport");
		const child = element(".active-task-list > li:last-child", bar);
		check(element(".active-task-name", child).textContent === "LinksWorker", "Long activity was attributed to the wrong task");
		readEnding(list, element(".active-task-brief", child), "BriefEnd");
		readEnding(list, element(".active-task-activity", child), "ActivityEnd");
		check(list.scrollTop > 0 && list.scrollWidth <= list.clientWidth + 1, "Expanded task text needed horizontal scrolling");
		check(transcript.scrollTop === transcriptTop, "Reading long task activity moved the paused transcript");
	}));

	run("background timers reset only for activity owned by that row", () => {
		const originalNow = Date.now;
		let now = originalNow();
		Date.now = () => now;
		try {
			const queued = { id: "root-timer", title: "Root timer", status: "running", startedAt: now - 10_000 };
			const queue = { tasks: [queued], autoRun: true };
			send({ type: "queue", queue });
			const id = "TimedChild";
			const progress = (durationMs: number, recentOutput?: string[]) => event({ type: "subagent_progress", payload: { progress: { id, status: "running", durationMs, recentOutput } } });
			progress(3_000);
			const summary = element(".active-tasks > summary");
			summary.click();
			check(!summary.querySelector(".active-task-timers"), "Timers appeared in the disclosure summary");
			const [root, child] = document.querySelectorAll(".active-task-list > li");
			const timers = (row: Element) => [row.querySelector(".active-task-last-activity")?.textContent, row.querySelector(".active-task-elapsed")?.textContent].join(" / ");
			check(timers(root) === "— / 10s" && timers(child) === "— / 3s", "No live activity should be reported on first receipt");
			progress(3_000, ["One finding"]);
			now += 4_000;
			progress(7_000, ["One finding"]);
			check(timers(child) === "4s / 7s", "A repeat snapshot reset the child activity timer");
			event({ type: "tool_execution_update", toolCallId: "root-clock-tool", toolName: "read", partialResult: { content: "more output" } });
			check(timers(root) === "0s / 14s" && timers(child) === "4s / 7s", "Root tool activity changed the wrong timer");
			now += 2_000;
			const output = { type: "assistant", role: "assistant", content: [{ type: "text", text: "New finding" }] };
			const childMessage = { type: "message_update", messageId: "child-finding", message: output };
			event({ type: "subagent_event", payload: { id, event: childMessage } });
			send({ type: "queue", queue });
			check(timers(root) === "2s / 16s" && timers(child) === "0s / 9s", "Child output should reset its own activity age without changing either start time");
			now += 2_000;
			event({ type: "subagent_event", payload: { id, event: { ...childMessage, message: { ...output, content: [...output.content, { type: "thinking", thinking: "Hidden", display: false }] } } } });
			progress(11_000);
			check(timers(child) === "2s / 11s", "A snapshot with unchanged output and hidden thinking reset the timer");
		} finally {
			Date.now = originalNow;
		}
	});

	run("reconnect restores active subagents without promoting replay-only work", () => {
		const retained = { type: "subagent_progress", payload: { progress: { id: "retained", status: "running", description: "Retained active task", durationMs: 3_000 } } };
		const historical = { type: "subagent_lifecycle", payload: { id: "historical", status: "started", description: "Historical start" } };
		init([historical], { subagents: [retained] });
		const bar = element<HTMLDetailsElement>(".active-tasks");
		check(text(".active-task-count") === "1 running" && text(".active-task-preview") === "retained", "Reconnect did not restore the task name in the collapsed summary");
		element(".active-tasks > summary").click();
		check(text(".active-task-name") === "retained" && text(".active-task-brief") === "Retained active task", "Reconnect did not restore the separate task name and brief");
		send({ type: "connection", connected: false });
		check(bar.hidden, "Disconnected chat reported current background work");
		init([retained, historical]);
		check(bar.hidden, "A replayed running frame revived work missing from the reconnect snapshot");
	});

	run("live bootstrap shows the SVG banner only for a confirmed empty transcript", async () => {
		check(!bannerVisibleAtBoot, "Chat showed the banner before the first host message");
		currentId += "-bootstrap";
		const starting = { ...meta, id: currentId, status: "starting" };
		send({ type: "bootstrap", meta: starting, connected: false, home: "/home/test", commands: [] });
		includes(".banner", "Connecting to OMP…");
		check(element(".starters").classList.contains("hidden"), "Unknown history showed empty-session starters");
		check(!bannerVisible(), "Unknown history showed the empty chat banner");
		send({ type: "connection", connected: true });
		send({ type: "meta", meta: { ...starting, historyLoad: { phase: "reading", received: 100, total: 120 } } });
		includes(".banner", "100 of 120 messages");
		send({ type: "meta", meta: { ...starting, status: "idle", historyLoad: { phase: "restoring" } } });
		includes(".banner", "Restoring transcript…");
		check(!bannerVisible(), "Restoring history showed the empty chat banner");
		init();
		check(!element(".starters").classList.contains("hidden"), "Confirmed empty transcript did not restore starters");
		const banner = element<HTMLImageElement>(bannerSelector);
		check(bannerVisible(), "Confirmed empty transcript did not show the banner");
		await banner.decode();
		check(banner.getAttribute("src") === "pilot-banner.svg", "Confirmed empty transcript did not use the SVG banner");
		check(banner.alt === "Put OMP in the pilot seat!", "Empty chat banner did not have the expected alt text");
		check(banner.naturalWidth === 1160 && banner.naturalHeight === 240, "Empty chat banner did not have the expected intrinsic size");
		const version = element(".empty-banner-version");
		check(version.checkVisibility() && version.textContent === "v1.2.3", "Empty chat did not show the Pilot version");
		const image = banner.getBoundingClientRect();
		const label = version.getBoundingClientRect();
		check(label.left >= image.left + image.width / 2 && label.right < image.right
			&& label.top >= image.top + image.height / 2 && label.bottom < image.bottom,
			"Pilot version was not inside the lower-right corner of the banner");
		const style = getComputedStyle(version);
		check(style.fontWeight === "700" && style.opacity === "0.9", "Pilot version was not bold at 90% opacity");
		includes(".empty-hints", "Close the editor and reconnect later. Work continues on an awake workspace host: your computer locally, the server over SSH.");
		draft("An unsent prompt");
		await updated();
		check(element<VscodeTextarea>(".input").value === "An unsent prompt" && bannerVisible(),
			"An unsent draft should not hide the empty chat banner");
		draft("");
		send({ type: "meta", meta: { ...meta, id: currentId, status: "stopped" } });
		check(!bannerVisible(), "Stopped empty chat still showed the banner");
		const prompt = "A restored prompt";
		init([], { messages: [{ role: "user", content: prompt }] });
		includes(".transcript .msg.user .bubble", prompt);
		check(!bannerVisible(), "Restored conversation showed the empty chat banner alongside its prompt");
		check(!version.checkVisibility(), "Restored conversation still showed the banner version");
	}, false);

	run("footer and polite announcement distinguish startup, history, live disconnect and intentional stop", () => {
		check(coldStatus === "Connecting to OMP…" && coldAnnouncement === "Connecting to OMP", "Cold start claimed connection loss before first contact");
		const starting = { ...meta, id: currentId, status: "starting" };
		send({ type: "bootstrap", meta: starting, connected: false, home: "/home/test", commands: [] });
		send({ type: "connection", connected: false });
		assertStatus("connecting", "Connecting to OMP…", "Connecting to OMP");
		send({ type: "connection", connected: true });
		assertStatus("loading", "Loading history…", "Loading history");
		includes(".banner", "Reading history");
		send({ type: "connection", connected: false });
		assertStatus("disconnected", "Connection lost · activity unknown", "Connection lost; current activity is unknown");
		send({ type: "connection", connected: true });
		assertStatus("loading", "Loading history…", "Loading history");
		init();
		assertStatus("ready", "Ready", "omp is ready");
		send({ type: "connection", connected: false });
		assertStatus("disconnected", "Connection lost · activity unknown", "Connection lost; current activity is unknown");
		includes(".banner", "Connection lost");
		send({ type: "connection", connected: true });
		assertStatus("loading", "Loading history…", "Loading history");
		init();
		assertStatus("ready", "Ready", "omp is ready");
		const stopped = { ...meta, id: currentId, status: "stopped" };
		send({ type: "meta", meta: stopped });
		assertStatus("stopped", "Stopped", "Session stopped");
		send({ type: "connection", connected: false });
		assertStatus("stopped", "Stopped", "Session stopped");
		includes(".banner", "transcript is read-only");
	}, false);

	run("assigned input and the focused answer survive the authoritative snapshot", async () => {
		const request = { id: "pending-confirmation", method: "confirm", title: "Approve?", message: "Review this action" };
		const inputRequest = { id: "pending-input", method: "input", title: "Project name" };
		const obsolete = { id: "obsolete-confirmation", method: "confirm", title: "No longer pending" };
		const idle = { ...meta, id: currentId };
		const initializing = { status: "initializing", revision: 1 };
		send({ type: "dialogs", requests: [request, inputRequest, obsolete] });
		send({ type: "bootstrap", meta: { ...idle, status: "starting", permissionState: initializing }, connected: true, home: "/home/test", commands: [] });
		assertStatus("needs-input", "Needs input", "omp needs your input");
		includes(".banner", "Review request");
		await updated();
		const no = element<VscodeButton>('[data-request-id="pending-confirmation"] .dactions vscode-button:nth-child(2)');
		const input = element<VscodeTextfield>('[data-request-id="pending-input"] vscode-textfield');
		input.wrappedElement.value = "Unsubmitted answer";
		input.wrappedElement.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true }));
		no.focus();
		check(no.textContent === "No" && document.activeElement === no, "Could not focus No before the snapshot");
		init([], { pendingUi: [request, inputRequest] });
		await updated();
		check(document.activeElement === no, "The snapshot replaced the focused No answer");
		check(element<VscodeTextfield>('[data-request-id="pending-input"] vscode-textfield').wrappedElement.value === "Unsubmitted answer", "The snapshot discarded an unsubmitted answer");
		check(!document.querySelector('[data-request-id="obsolete-confirmation"]'), "The snapshot kept an obsolete assignment");
		assertStatus("needs-input", "Needs input", "omp needs your input");
		send({ type: "uiResolved", id: request.id });
		send({ type: "uiResolved", id: inputRequest.id });
		assertStatus("ready", "Ready", "omp is ready");
		send({ type: "dialogs", requests: [request] });
		assertStatus("needs-input", "Needs input", "omp needs your input");
		send({ type: "meta", meta: { ...idle, permissionState: initializing } });
		send({ type: "dialogs", requests: [] });
		assertStatus("blocked", "Policy blocked", "Permission policy is not ready; execution is blocked");
		send({ type: "meta", meta: { ...idle, permissionState: { status: "ready", revision: 1 } } });
		assertStatus("ready", "Ready", "omp is ready");
		send({ type: "dialogs", requests: [inputRequest] });
		await updated();
		element<VscodeTextfield>('[data-request-id="pending-input"] vscode-textfield').wrappedElement.value = "Private answer from previous session";
		currentId += "-different-session";
		init([], { pendingUi: [{ ...inputRequest, title: "Project name in the new session" }] });
		await updated();
		includes('[data-request-id="pending-input"] .dtitle', "Project name in the new session");
		check(element<VscodeTextfield>('[data-request-id="pending-input"] vscode-textfield').wrappedElement.value === "", "A reused request ID carried an answer across sessions");
	}, false);

	async function freshComposer(body: (chat: {
		doc: Document;
		input: VscodeTextarea;
		chatPosts: typeof posts;
		sendToChat: typeof send;
		start: (extra?: Record<string, unknown>) => void;
		typeText: (text: string) => void;
	}) => void | Promise<void>, savedState?: unknown): Promise<void> {
		const { frame, loaded } = createChatFrame();
		frame.width = "480";
		frame.height = "340";
		document.body.append(frame);
		try {
			await loaded;
			const chatWindow = frame.contentWindow!;
			const doc = chatWindow.document;
			Reflect.set(chatWindow, "testSavedState", savedState);
			const chatPosts = Reflect.get(chatWindow, "testPosts") as typeof posts;
			const pendingFrames = Reflect.get(chatWindow, "testFrames") as typeof frames;
			const input = element<VscodeTextarea>(".input", doc);
			await input.updateComplete;
			function sendToChat(data: Record<string, unknown>): void {
				chatWindow.dispatchEvent(new MessageEvent("message", { data }));
				flush(pendingFrames);
			}
			function start(extra?: Record<string, unknown>): void {
				sendToChat({ type: "composerContext", context: { sessionId: currentId, generation: caseNumber } });
				sendToChat({
					type: "init", meta: { ...meta, id: currentId, permissionState: { status: "ready" } }, conversationId: currentId, state: baseState,
					commands: [], messages: [], inflight: null, runningTools: [], pendingUi: [],
					presentation: { statuses: {}, widgets: {} }, subagents: [], changes: [], diffGeneration: 0,
					inlineDiffSources: [], connected: true, home: "/home/test", queue: null, ...extra,
				});
			}
			function typeText(text: string): void {
				input.wrappedElement.value = text;
				input.wrappedElement.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true }));
				flush(pendingFrames);
			}
			await body({ doc, input, chatPosts, sendToChat, start, typeText });
			const chatErrors = Reflect.get(chatWindow, "testErrors") as typeof errors;
			check(chatErrors.length === 0, `Composer startup errors: ${chatErrors.join("; ")}`);
		} finally {
			frame.remove();
		}
	}

	run("a disk draft restores exact text without webview state and protects it against older native snapshots", () => freshComposer(({ input, chatPosts, sendToChat, start, typeText }) => {
		const stored = { id: "stored", text: "  first line  \n\n\tlast line \n", revision: "consumed" };
		const saves = () => chatPosts.filter(message => message.type === "saveDraft");
		sendToChat({ type: "bootstrap", meta: { ...meta, id: currentId, status: "starting" }, draft: stored, connected: true, commands: [], home: "/home/test" });
		const presentation = { statuses: {}, widgets: {}, composerRevision: "older", composerText: "Older editor text" };
		start({ presentation });
		sendToChat({ type: "event", ev: { type: "extension_ui_request", id: stored.revision, method: "set_editor_text", text: "Previously consumed text" } });
		check(input.value === stored.text && input.wrappedElement.value === stored.text && saves().length === 0,
			"Startup altered exact disk text, lost the native revision, or echoed a restore");
		input.wrappedElement.setSelectionRange(stored.text.length, stored.text.length);
		sendToChat({ type: "insertText", text: "Selected source", requireFocus: true });
		const selected = `${stored.text}Selected source`;
		const insertion = saves()[0];
		const inserted = insertion?.draft as StoredDraft | undefined;
		check(input.value === selected && insertion?.sessionId === currentId && insertion.previousId === stored.id && inserted?.text === selected && inserted.revision === stored.revision,
			"An explicit editor selection did not extend and save the restored draft");
		typeText(selected);
		check(saves().length === 1, "An input event without an edit saved the draft again");
		sendToChat({ type: "event", ev: { type: "extension_ui_request", id: "new-editor", method: "set_editor_text", text: "New live editor text" } });
		const replacement = saves()[1];
		const replaced = replacement?.draft as StoredDraft | undefined;
		check(input.wrappedElement.value === "New live editor text" && replacement?.previousId === inserted.id && replaced?.text === "New live editor text" && replaced.revision === "new-editor",
			"Startup protection blocked a new native editor request or failed to save its revision");
		check(!chatPosts.some(message => message.type === "prompt"), "Restoring or editing a draft submitted it");
	}), false);

	run("sending a native edit clears its other surface but not text retyped during admission", () => freshComposer(editor => freshComposer(async side => {
		const request = { type: "extension_ui_request", id: "shared-editor", method: "set_editor_text", text: "Review this" };
		for (const chat of [editor, side]) {
			chat.start({ draft: null });
			chat.sendToChat({ type: "event", ev: request });
			check(chat.input.value === request.text && !chat.chatPosts.some(message => message.type === "prompt"), "The native edit was lost or sent automatically");
		}
		await submitDraft(editor.doc);
		const prompt = editor.chatPosts.find(message => message.type === "prompt");
		check(prompt?.text === request.text && typeof prompt.draftId === "string", "Send did not identify the native draft");
		editor.typeText("");
		editor.typeText(request.text);
		const clear = { type: "draftChanged", sessionId: currentId, previousId: prompt.draftId, draft: { id: "accepted", text: "", revision: request.id } };
		side.sendToChat(clear);
		editor.sendToChat(clear);
		editor.sendToChat({ type: "promptResult", requestId: prompt.requestId, accepted: true });
		check(side.input.value === "" && editor.input.value === request.text, "Admission left the submitted native edit in the side bar or cleared the new edit");
	})), false);

	run("a saved clear beats stale webview state and never transfers to another session", () => freshComposer(({ input, chatPosts, sendToChat, start }) => {
		const blank = { id: "clear", text: "", revision: "consumed" };
		const presentation = { statuses: {}, widgets: {}, composerRevision: "earlier", composerText: "Already sent" };
		start({ draft: blank, presentation });
		check(input.value === "" && input.wrappedElement.value === "", "An accepted draft reappeared from stale webview or editor state");
		start({ meta: { ...meta, id: `${currentId}-other` } });
		sendToChat({ type: "draftChanged", sessionId: currentId, previousId: blank.id, draft: { id: "from-other-session", text: "Wrong session" } });
		check(input.value === "" && !chatPosts.some(message => message.type === "saveDraft" || message.type === "prompt"), "A restore or stale session update changed the new session or was echoed");
	}, { sessionId: currentId, draft: "Already sent", composerRevision: "earlier" }), false);

	run("the first bind keeps edits typed while the stored draft was loading", () => freshComposer(({ input, chatPosts, start, typeText }) => {
		const typed = "  typed before bind\n";
		typeText(typed);
		start({ draft: { id: "stored", text: "Older persisted text", revision: "native" } });
		const saves = chatPosts.filter(message => message.type === "saveDraft");
		const saved = saves[0]?.draft as StoredDraft | undefined;
		check(input.value === typed && saves.length === 1 && saves[0].previousId === "stored" && saved?.text === typed && saved.revision === "native",
			"Binding discarded or failed to persist the edit typed during startup");
		check(!chatPosts.some(message => message.type === "prompt"), "Binding submitted the edit typed during startup");
	}), false);

	run("primary Send steers by default and respects the configured busy delivery without opening the chooser", () => freshComposer(async ({ doc, chatPosts, sendToChat, start, typeText }) => {
		start({ state: { ...baseState, isStreaming: true } });
		const button = element<VscodeButton>(".send", doc);
		const chooser = element(".busy-send-chooser", doc);
		for (const [delivery, label] of [["steer", "Steer current turn"], ["followUp", "Queue follow-up"]] as const) {
			if (delivery === "followUp") sendToChat({ type: "chatConfig", sendWhileBusy: delivery, toolCardsCollapsed: true, settingDefaults: {} });
			typeText(`Working draft for ${delivery}`);
			check(button.getAttribute("aria-label") === label && !chooser.checkVisibility(), "Primary Send advertised the wrong busy destination or opened options");
			await submitDraft(doc);
			const prompts = chatPosts.filter(message => message.type === "prompt");
			const prompt = prompts.at(-1);
			check(prompts.length === (delivery === "steer" ? 1 : 2) && prompt?.text === `Working draft for ${delivery}` && prompt.delivery === delivery && !chooser.checkVisibility(),
				"Primary Send did not submit exactly once to the busy destination with the chooser closed");
			sendToChat({ type: "promptResult", requestId: prompt.requestId, accepted: true });
		}
	}), false);

	run("a legacy draft is promoted once without persisting changes to the delivery choice", () => freshComposer(async ({ doc, input, chatPosts, sendToChat, start }) => {
		start({ draft: null, state: { ...baseState, isStreaming: true } });
		const saves = () => chatPosts.filter(message => message.type === "saveDraft");
		const saved = saves()[0]?.draft as StoredDraft | undefined;
		check(input.value === "  Legacy draft\n" && saves().length === 1 && saves()[0].previousId === undefined && saved?.text === input.value && saved.revision === "legacy",
			"A missing draft file did not promote the unsent legacy state");
		sendToChat({ type: "chatConfig", sendWhileBusy: "steer", toolCardsCollapsed: true, settingDefaults: {} });
		const trigger = element<VscodeButton>(".send-options", doc);
		await trigger.updateComplete;
		trigger.click();
		const followUp = element<HTMLInputElement>('[data-delivery="followUp"]', doc);
		check(followUp.checkVisibility(), "The restored draft could not open the busy delivery choices");
		followUp.click();
		check(element<HTMLInputElement>('[data-delivery="followUp"]', doc).checked && saves().length === 1 && !chatPosts.some(message => message.type === "prompt"),
			"Changing delivery wrote or submitted the stored draft");
	}, { sessionId: currentId, draft: "  Legacy draft\n", composerRevision: "legacy" }), false);

	run("admission clears only the submitted edit and draft updates from other surfaces are not echoed", () => freshComposer(async ({ doc, input, chatPosts, sendToChat, start, typeText }) => {
		start({ draft: { id: "submitted", text: "First prompt", revision: "native" } });
		const prompts = () => chatPosts.filter(message => message.type === "prompt");
		const saves = () => chatPosts.filter(message => message.type === "saveDraft");
		await submitDraft(doc);
		const first = prompts()[0];
		check(first?.draftId === "submitted" && input.value === "First prompt", "Submitting did not identify and keep the draft pending admission");
		typeText("  New edit\n");
		const edit = saves()[0]?.draft as StoredDraft | undefined;
		check(edit?.text === "  New edit\n" && edit.id !== "submitted" && saves()[0].previousId === "submitted", "Typing while admission was pending did not save a new edit");
		sendToChat({ type: "draftChanged", sessionId: currentId, previousId: "submitted", draft: { id: "stale-clear", text: "" } });
		sendToChat({ type: "draftChanged", sessionId: `${currentId}-other`, previousId: edit.id, draft: { id: "wrong", text: "Wrong session" } });
		sendToChat({ type: "promptResult", requestId: first.requestId, accepted: true });
		check(input.wrappedElement.value === edit.text, "An older acknowledgement or unrelated update lost the newer edit");
		sendToChat({ type: "draftChanged", sessionId: currentId, previousId: edit.id, draft: { id: "peer", text: "Peer edit", revision: "native" } });
		check(String(input.wrappedElement.value) === "Peer edit" && saves().length === 1, "The matching peer update did not apply once without echoing");
		await submitDraft(doc);
		const second = prompts()[1];
		check(second?.draftId === "peer", "The next prompt did not identify the synchronized edit");
		sendToChat({ type: "draftChanged", sessionId: currentId, previousId: "peer", draft: { id: "clear", text: "", revision: "native" } });
		sendToChat({ type: "promptResult", requestId: second.requestId, accepted: true });
		check(String(input.value) === "" && saves().length === 1 && prompts().length === 2, "Admission did not leave the matching draft cleared without writing or resending");

		typeText("Submitted from this surface");
		await submitDraft(doc);
		const third = prompts()[2];
		check(third?.text === "Submitted from this surface", "Could not submit the next local edit");
		// The host accepted the prompt but kept a divergent disk edit, so there is no draftChanged clear.
		sendToChat({ type: "promptResult", requestId: third.requestId, accepted: true });
		check(String(input.value) === "" && saves().length === 2, "Admission did not clear the local editor or tried to clear the newer disk draft");
	}), false);

	run("stored images and files hydrate quietly; replacement and removal save independent attachment edits", () => freshComposer(async ({ doc, chatPosts, sendToChat, start, typeText }) => {
		const image = { name: "restored.png", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a+V0AAAAASUVORK5CYII=" };
		const file = { name: "original.txt", path: "/project/original.txt" };
		const saved = { images: [image], files: [file], ids: ["image", "file"] };
		const saves = () => chatPosts.filter(message => message.type === "saveDraftAttachments");
		start({ draft: null, draftAttachments: saved });
		const imageElement = element<HTMLImageElement>(".attachments img", doc);
		check(imageElement.src === `data:image/png;base64,${image.data}` && element(".att-file", doc).textContent?.includes(file.name), "Restored mixed attachments lost their inline bytes or file reference");
		typeText("A text-only edit");
		check(saves().length === 0 && !JSON.stringify(Reflect.get(doc.defaultView!, "testSavedState")).includes(image.data), "Restoring attachments or editing text wrote attachment bytes");

		const replace = element<VscodeButton>(".att-file .draft-context-reselect", doc);
		await replace.updateComplete;
		replace.click();
		const pick = chatPosts.find(message => message.type === "pickFiles");
		check(typeof pick?.operationId === "number", "The staged file could not be reselected");
		sendToChat({ type: "attachFiles", operationId: pick.operationId, images: [], files: [file] });
		const changed = saves()[0]?.attachments as DraftAttachments | undefined;
		check(changed && changed.ids[0] === "image" && changed.ids[1] !== "file" && changed.files[0]?.path === file.path
			&& JSON.stringify(saves()[0].previousIds) === JSON.stringify(saved.ids), "Reselecting identical bytes did not give only the replaced file a new identity");
		const remove = element<VscodeButton>(".att-image .att-x", doc);
		await remove.updateComplete;
		remove.click();
		const removed = saves()[1]?.attachments as DraftAttachments | undefined;
		check(removed?.images.length === 0 && removed.ids[0] === changed.ids[1] && !doc.querySelector(".att-image"), "Removing an image saved the wrong remaining attachment");

		sendToChat({ type: "draftAttachmentsChanged", sessionId: currentId, previousIds: saved.ids, attachments: saved });
		check(!doc.querySelector(".att-image"), "A stale peer update restored a removed image");
		start({ meta: { ...meta, id: `${currentId}-other` }, draft: null });
		sendToChat({ type: "draftAttachmentsChanged", sessionId: currentId, previousIds: [], attachments: saved });
		check(!doc.querySelector(".attachments .att-file, .attachments .att-image") && saves().length === 2 && !chatPosts.some(message => message.type === "prompt"),
			"Switching sessions carried over, rewrote, or submitted attachments");
	}), false);

	run("attachment admission preserves pending file reads and clears only submitted attachment identities", () => freshComposer(async ({ doc, chatPosts, sendToChat, start }) => {
		const original = { name: "original.txt", path: "/project/original.txt" };
		const empty = { images: [], files: [], ids: [] };
		const saves = () => chatPosts.filter(message => message.type === "saveDraftAttachments");
		const prompts = () => chatPosts.filter(message => message.type === "prompt");
		start({ draft: null, draftAttachments: { ...empty, files: [original], ids: ["original"] } });
		await submitDraft(doc);
		const first = prompts()[0];
		check(JSON.stringify(first?.attachmentIds) === '["original"]' && doc.querySelector(".att-file"), "Sending omitted the restored ID or removed the pending attachment");

		const win = doc.defaultView! as Window & typeof globalThis;
		const transfer = new DataTransfer();
		for (const content of ["second", "third"]) transfer.items.add(new File([content], `${content}.txt`, { type: "text/plain" }));
		const nativeRead = win.FileReader.prototype.readAsDataURL;
		const reads: Array<{ reader: FileReader; blob: Blob }> = [];
		win.FileReader.prototype.readAsDataURL = function (this: FileReader, blob: Blob) { reads.push({ reader: this, blob }); };
		try {
			element(".transcript", doc).dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
			sendToChat({ type: "draftAttachmentsChanged", sessionId: currentId, previousIds: ["original"], attachments: empty });
			sendToChat({ type: "promptResult", requestId: first.requestId, accepted: true });
			check(!doc.querySelector(".att-file") && element(".attachment-read-status", doc).checkVisibility() && saves().length === 0,
				"Applying the accepted clear canceled the pending reads or echoed the disk update");
			for (let index = 0; index < 2; index++) {
				const read = reads.shift();
				check(read, "The attachment update interrupted the multi-file drop");
				const { promise: loaded, resolve } = Promise.withResolvers<void>();
				read.reader.addEventListener("loadend", () => resolve(), { once: true });
				nativeRead.call(read.reader, read.blob);
				await loaded;
			}
		} finally {
			win.FileReader.prototype.readAsDataURL = nativeRead;
		}
		const dropped = saves()[0]?.attachments as DraftAttachments | undefined;
		check(saves().length === 1 && dropped?.files[0]?.data === btoa("second") && dropped.files[1]?.data === btoa("third") && dropped.ids[0] !== dropped.ids[1]
			&& prompts().length === 1, "The completed drop did not persist both files together without sending");
		await submitDraft(doc);
		const second = prompts()[1];
		check(second && JSON.stringify(second.attachmentIds) === JSON.stringify(dropped.ids), "The next prompt did not identify both submitted files");
		const later = { name: "later.txt", path: "/project/later.txt" };
		sendToChat({ type: "attachFiles", files: [later], images: [] });
		sendToChat({ type: "draftAttachmentsChanged", sessionId: currentId, previousIds: dropped.ids, attachments: empty });
		sendToChat({ type: "promptResult", requestId: second.requestId, accepted: true });
		const remaining = saves()[2]?.attachments as DraftAttachments | undefined;
		check(saves().length === 3 && remaining?.files.length === 1 && remaining.files[0].path === later.path
			&& doc.querySelector(".att-file")?.textContent?.includes(later.name) && doc.querySelectorAll(".att-file").length === 1,
			"Admission restored old attachments, removed a newer attachment, or failed to persist the selective clear");
	}), false);

	run("an insert delivered before init preserves the unsent draft through startup editor history", async () => {
		const starting = { ...meta, id: currentId, status: "starting" };
		send({ type: "bootstrap", meta: starting, connected: true, home: "/home/test", commands: [] });
		await updated();
		const input = element<VscodeTextarea>(".input");
		draft("Local draft");
		input.wrappedElement.setSelectionRange(input.value.length, input.value.length);
		send({ type: "insertText", text: "Selected source", requireFocus: true });
		const presentation = { statuses: {}, widgets: {}, composerRevision: "historical-editor", composerText: "Older editor text" };
		init([], { presentation });
		check(input.value === "Local draft\nSelected source", "Historical editor text discarded the draft or duplicated the selection");
		init([], { presentation });
		check(input.value === "Local draft\nSelected source", "Another copy of the snapshot replaced the newer local draft");
		noSubmission();
		ui("set_editor_text", { id: "live-editor", text: "New live editor text" });
		check(String(input.value) === "New live editor text", "Startup draft protection masked a new live editor command");
	}, false);

	run("a reconnect snapshot replaces an earlier host draft when there was no local edit", async () => {
		send({ type: "bootstrap", meta: { ...meta, id: currentId, status: "starting" }, connected: true, home: "/home/test", commands: [] });
		await updated();
		ui("set_editor_text", { id: "live-before-init", text: "Earlier host draft" });
		check(element<VscodeTextarea>(".input").value === "Earlier host draft", "Live editor text was not applied");
		send({ type: "connection", connected: false });
		init([], { presentation: { statuses: {}, widgets: {}, composerRevision: "on-reconnect", composerText: "Newer host draft" } });
		check(element<VscodeTextarea>(".input").value === "Newer host draft", "Earlier host text was mistaken for a local edit");
		noSubmission();
	}, false);

	run("an insert delivered after init extends the restored startup editor text once", async () => {
		init([], { presentation: { statuses: {}, widgets: {}, composerRevision: "historical-editor", composerText: "Restored editor text" } });
		await updated();
		const input = element<VscodeTextarea>(".input");
		input.wrappedElement.setSelectionRange(input.value.length, input.value.length);
		send({ type: "insertText", text: "Selected source", requireFocus: true });
		check(input.value === "Restored editor text\nSelected source", "Insertion did not extend the restored editor text exactly once");
		noSubmission();
	}, false);

	run("Focus Chat returns to a stopped conversation without moving the reading position", () => shortChat(async (doc, sendToChat) => {
		const transcript = pauseShortTranscript(doc, sendToChat);
		sendToChat({ type: "meta", meta: { ...meta, id: currentId, status: "stopped" } });
		const input = element<VscodeTextarea>(".input", doc);
		await input.updateComplete;
		const top = transcript.scrollTop;
		check(input.disabled && top > 0, "Expected a read-only conversation paused in its history");
		const source = element(".transcript");
		source.focus({ preventScroll: true });
		sendToChat({ type: "focusComposer", requireFocus: true });
		check(document.activeElement === source && !doc.hasFocus(), "Deferred focus took over from another conversation");
		sendToChat({ type: "focusComposer" });
		check(doc.hasFocus() && doc.activeElement === transcript, "Explicit Focus Chat did not focus the stopped conversation");
		check(transcript.scrollTop === top, "Focus Chat moved the stopped conversation away from the reading position");
	}));

	run("passive snapshot and confirmation leave external focus alone; actual chat focus is reported", async () => {
		const source = document.createElement("input");
		const { frame, loaded } = createChatFrame();
		document.body.append(source, frame);
		try {
			source.focus();
			await loaded;
			const chatWindow = frame.contentWindow!;
			const chatDocument = chatWindow.document;
			const chatPosts = Reflect.get(chatWindow, "testPosts") as Array<Record<string, unknown>>;
			const chatFrames = Reflect.get(chatWindow, "testFrames") as Map<number, FrameRequestCallback>;
			const focusReports = () => chatPosts.filter(message => message.type === "chatFocused").length;
			const externalFocus = () => document.activeElement === source && !chatDocument.hasFocus();
			function sendToChat(data: Record<string, unknown>): void {
				chatWindow.dispatchEvent(new MessageEvent("message", { data }));
				flush(chatFrames);
			}
			check(externalFocus() && focusReports() === 0, "Passive startup claimed focus");
			const snapshot = {
				type: "init", meta: { ...meta, id: currentId }, conversationId: currentId, state: baseState,
				commands: [], messages: [], inflight: null, runningTools: [], pendingUi: [],
				presentation: { statuses: {}, widgets: {} }, subagents: [], changes: [], diffGeneration: 0,
				inlineDiffSources: [], connected: true, home: "/home/test", queue: null,
			};
			sendToChat(snapshot);
			const composer = chatDocument.querySelector<VscodeTextarea>(".input");
			check(composer, "Missing composer in focused chat fixture");
			await composer.updateComplete;
			check(externalFocus() && focusReports() === 0, "Late init took focus from the source input");
			sendToChat({ type: "focusComposer", requireFocus: true });
			sendToChat({ type: "insertText", text: "Selected source", requireFocus: true });
			check(composer.value === "Selected source" && externalFocus() && focusReports() === 0, "Deferred composer actions failed to save the selection without disturbing external focus");
			sendToChat({ type: "dialogs", requests: [{ id: "late-confirmation", method: "confirm", title: "Allow action?" }] });
			const confirm = chatDocument.querySelector<VscodeButton>('[data-request-id="late-confirmation"] vscode-button');
			const review = chatDocument.querySelector<VscodeButton>(".review-request");
			check(confirm && review, "The pending confirmation is not accessible from Review request");
			await Promise.all([confirm.updateComplete, review.updateComplete]);
			check(externalFocus() && focusReports() === 0, "Late confirmation took focus from the source input");
			sendToChat({ type: "focusComposer" });
			check(chatDocument.activeElement === composer && focusReports() === 1, "Explicit Focus Chat did not focus and report the composer");
			source.focus();
			review.focus();
			review.click();
			await confirm.updateComplete;
			check(chatDocument.activeElement === confirm && focusReports() === 2, "Returning to chat did not report focus or allow reviewing the confirmation");
			sendToChat({ type: "uiResolved", id: "late-confirmation" });
			sendToChat({ type: "event", ev: { type: "agent_start" } });
			const stop = chatDocument.querySelector<VscodeButton>(".composer .stop");
			check(stop && !stop.classList.contains("hidden"), "No active turn to settle while focus is external");
			await stop.updateComplete;
			stop.focus();
			source.focus();
			sendToChat(snapshot);
			check(externalFocus() && focusReports() === 2, "Late settlement stole focus trying to restore it from the Stop button");
			sendToChat({ type: "focusComposer" });
			composer.wrappedElement.blur();
			check(chatDocument.hasFocus() && chatDocument.activeElement === chatDocument.body, "Chat did not own focus at the start of confirmation assignment");
			sendToChat({ type: "dialogs", requests: [{ id: "deferred-confirmation", method: "confirm", title: "Allow deferred action?" }] });
			const deferred = chatDocument.querySelector<VscodeButton>('[data-request-id="deferred-confirmation"] vscode-button');
			check(deferred, "Missing deferred confirmation");
			source.focus();
			await deferred.updateComplete;
			check(externalFocus() && focusReports() === 3, "Deferred confirmation focus took over after the source input became active");
		} finally {
			frame.remove();
			source.remove();
		}
	});
	for (const activation of ["keyboard-enter", "restore"] as const) run(`lazy inline diffs keep native actions and expand across a hunk gap (${activation})`, async () => {
		const toolCallId = "lazy-edit";
		const file = "/project/large.ts";
		init([], { diffGeneration: 2, inlineDiffSources: [{ toolCallId, revision: 1, paths: [file] }] });
		event({ type: "tool_execution_start", toolCallId, toolName: "edit", args: { path: file } });
		event({ type: "tool_stream_update", toolCallId, toolName: "edit", update: { delta: "Proposed edit: const value99 = 99;" } });
		check(text(`[data-tool-call-id="${toolCallId}"] .tool-preview:not(.hidden)`).includes("Proposed edit"), "Running edit lost its preview");
		event({ type: "tool_execution_end", toolCallId, toolName: "edit", result: { content: [] } });
		const card = element<HTMLDetailsElement>(`[data-tool-call-id="${toolCallId}"]`);
		const nativeDiffSelector = 'vscode-button[title="Open in VS Code\'s diff editor"]';
		const nativeDiff = card.querySelector<VscodeButton>(nativeDiffSelector);
		check(nativeDiff, "Inline diff demand blocked the native Diff action");
		nativeDiff.click();
		check(posts.some(post => post.type === "openDiff" && post.toolCallId === toolCallId && post.path === file), "Native Diff did not address the correct file");
		const first = Array.from({ length: 80 }, (_, i) => ({ t: "+", n: i + 1, s: `const value${i} = ${i};` }));
		const rest = Array.from({ length: 20 }, (_, i) => ({ t: "+", n: i + 101, s: `const value${i + 80} = ${i + 80};` }));
		const hunks = [{ oldStart: 1, newStart: 1, skipped: 0, lines: first }, { oldStart: 21, newStart: 101, skipped: 20, lines: rest }];
		const patch = { type: "diffs", toolCallId, revision: 1, diffs: { [file]: { hunks, added: 100, removed: 0, trailing: 0 } } };
		send({ ...patch, generation: 1 });
		check(!card.querySelector(".dl"), "A stale diff reply hydrated the current transcript");
		check(card.querySelector(".tool-preview:not(.hidden)"), "Preview disappeared before the inline diff arrived");
		send({ ...patch, generation: 2 });
		check(!card.querySelector(".tool-preview:not(.hidden)") && !card.textContent?.includes("Proposed edit"), "Final inline diff left a duplicate preview");
		check(card.querySelectorAll(".dl").length === 80 && !card.textContent?.includes("value99"), "Large inline diff exceeded its initial preview");
		const pane = element(".diff", card);
		const more = element<VscodeButton>(".show-more", pane);
		await more.updateComplete;
		if (activation === "restore") {
			// Hydration replaces the file header; hold focus on the mounted action, not the pre-hydration reference.
			const currentDiff = element<VscodeButton>(nativeDiffSelector, card);
			await currentDiff.updateComplete;
			currentDiff.focus();
			check(document.activeElement === currentDiff, "Could not focus the native Diff action before restoration");
			more.click();
			check(document.activeElement === currentDiff, "Programmatic diff expansion stole focus from native Diff");
		} else {
			more.focus();
			check(document.activeElement === more, "Could not focus Show more before native activation");
			await browserStep(activation);
			const firstRevealed = element(".gap + .dl", pane);
			const outline = getComputedStyle(pane);
			check(document.activeElement === pane && outline.outlineStyle === "solid" && outline.outlineColor === "rgb(97, 167, 240)",
				"Keyboard expansion did not move visible focus into the diff pane");
			check(firstRevealed.textContent?.includes("const value80 = 80;"), "Expansion did not reveal the first code line after the hunk gap");
			const clip = pane.getBoundingClientRect();
			const boundary = firstRevealed.getBoundingClientRect();
			check(boundary.top >= clip.top && boundary.bottom <= clip.bottom && isHit(firstRevealed, boundary),
				"The first newly expanded row is outside the visible diff pane");
		}
		check(pane.textContent?.includes("value99") && !more.isConnected, "Expanding the diff did not expose its last line");
	});
	run("a numbered partial patch only gains live navigation when its identical final result arrives", () => {
		const toolCallId = "settled-numbered-edit";
		const toolName = "edit";
		const path = "/project/settled.ts";
		const result = { content: [], details: { diff: [" 15|Existing code", "+16|Appended code"].join("\n") } };
		event({ type: "tool_execution_start", toolCallId, toolName, args: { path } });
		event({ type: "tool_execution_update", toolCallId, toolName, partialResult: result });
		const card = element(`[data-tool-call-id="${toolCallId}"]`);
		const proposed = element(".tool-diffs .dl.add", card);
		check(proposed.textContent?.includes("Appended code") && !proposed.querySelector("button, [title], [tabindex]"),
			"A received partial patch was absent or advertised live navigation");
		proposed.click();
		check(!posts.some(post => post.type === "openFile"), "A partial patch opened an unconfirmed live line");
		event({ type: "tool_execution_end", toolCallId, toolName });
		const unconfirmed = element(".tool-diffs .dl.add", card);
		check(unconfirmed.textContent?.includes("Appended code") && !unconfirmed.querySelector("button, [title], [tabindex]"),
			"A resultless end must retain the partial patch without advertising live navigation");
		unconfirmed.click();
		check(!posts.some(post => post.type === "openFile"), "A resultless end made the retained partial line navigable");
		event({ type: "tool_execution_end", toolCallId, toolName, result });
		element(".tool-diffs .dl.add button.diff-open-line", card).click();
		const opened = posts.filter(post => post.type === "openFile");
		check(opened.length === 1 && opened[0]?.path === path && opened[0]?.line === 16,
			"The settled patch did not gain exact live navigation when its content stayed the same");
	});
	run("an otherwise unlabeled tool failure has a visible cue without color or hover", () => {
		for (const isError of [false, true]) event({ type: "tool_execution_end", toolCallId: `empty-result-${isError}`, toolName: "custom-tool", isError, result: { content: [] } });
		const success = element<HTMLDetailsElement>('[data-tool-call-id="empty-result-false"]');
		const failed = element<HTMLDetailsElement>('[data-tool-call-id="empty-result-true"]');
		const failedIcon = element(":scope > summary .card-icon", failed);
		const successIcon = element(":scope > summary .card-icon", success);
		const failureCue = element(":scope > summary .tool-outcome", failed);
		const successCue = element(":scope > summary .tool-outcome", success);
		for (const item of [failedIcon, successIcon, failureCue, successCue]) item.style.color = "#777";
		check(failedIcon.dataset.icon === successIcon.dataset.icon && failedIcon.getAttribute("aria-label") === "Error",
			"Adding a visible cue must preserve the tool's identity glyph and accessible error label");
		check(!failed.matches(":hover") && !success.open && !failed.open, "Tool comparison must start with unhovered, collapsed cards");
		for (const expanded of [false, true]) {
			success.open = expanded;
			failed.open = expanded;
			check(failureCue.textContent === "Error" && failureCue.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
				failureCue.getBoundingClientRect().width > 0 && !successCue.checkVisibility(),
				`The ${expanded ? "expanded" : "collapsed"} failure and routine success were indistinguishable without color`);
		}
	});
	run("narrow wait cards show distinct intent endings and retain keyboard access to Open log", () => shortChat(async (doc, sendToChat, chatPosts) => {
		const shared = "Inspect the rendered workspace changes and confirm the stored output for ";
		const jobs = ["Alpha", "Beta"].map((suffix, index) => ({ id: `job-${suffix}`, type: "bash", status: "failed",
			intent: shared + suffix, stage: `Stage ${index + 1}`, meta: { truncation: { artifactId: String(21 + index) } } }));
		sendToChat({ type: "event", ev: { type: "tool_execution_end", toolCallId: "wrapped-wait", toolName: "wait", result: { content: [], details: { jobs } } } });
		const transcript = element(".transcript", doc);
		const card = element<HTMLDetailsElement>('[data-tool-call-id="wrapped-wait"]', doc);
		card.open = true;
		for (const [index, suffix] of ["Alpha", "Beta"].entries()) {
			const row = element(`.wait-row:nth-child(${index + 1})`, card);
			readEnding(transcript, element(".wait-label", row), `${suffix} · Stage ${index + 1}`);
			const log = element("a.ext-link", row);
			log.scrollIntoView({ block: "nearest" });
			check(log.textContent === "Open log" && isHit(log), "Wrapping the intent made Open log unreachable");
		}
		const summary = element(":scope > summary", card);
		summary.focus();
		for (const [index, job] of jobs.entries()) {
			await browserStep("keyboard-tab");
			const log = element(`.wait-row:nth-child(${index + 1}) a.ext-link`, card);
			check(doc.activeElement === log, `Tab did not reach Open log for ${job.id}`);
			await browserStep("keyboard-enter");
			const opened = chatPosts.filter(post => post.type === "openLink");
			check(opened.length === index + 1 && opened[index]?.url === `local://${job.meta.truncation.artifactId}.log`,
				`Enter did not open the exact log URI for ${job.id}`);
		}
	}, 480));
	for (const suffix of ["#CD34", ""]) {
		run(`edit results deduplicate OMP's ${suffix ? "tagged" : "tagless"} file excerpt`, () => {
			const toolCallId = "file-edit";
			const path = "/project/src/status.ts";
			const header = `[src/status.ts${suffix}]`;
			const excerpt = [header, "18:const status = 'ready';", "…", "25:export { status };"].join("\n");
			const fallback = [`[src/other.ts${suffix}]`, "7:const other = true;"].join("\n");
			const warning = "Warnings:\nThe file was reformatted on save.";
			const content = [{ type: "text", text: [excerpt, fallback, warning].join("\n\n") }];
			const details = { path, firstChangedLine: 18, diff: ["-18|const status = 'loading';", "+18|const status = 'ready';"].join("\n") };
			event({ type: "tool_execution_end", toolCallId, toolName: "edit", result: { content, details } });
			const selector = `[data-tool-call-id="${toolCallId}"]`;
			includes(`${selector} .tool-diffs .dl.add`, "const status = 'ready';");
			const output = text(`${selector} .tool-output`);
			check(!output.includes(header) && !output.includes("const status = 'ready';"), "The duplicate code remained in the final tool output");
			check(output.includes(fallback) && output.includes(warning), "Unmatched file output or warning disappeared");
			toolEvidence({ edit: { showRawResultEvidence: true } });
			const raw = element<HTMLDetailsElement>(`${selector} .tool-structured:not(.hidden)`);
			raw.open = true;
			raw.dispatchEvent(new Event("toggle"));
			check(raw.textContent?.includes(header), "Raw evidence lost the original edit excerpt");
		});
	}
	for (const unavailable of ["missing-context", "stale-context", "policy"] as const) {
		run(`initialization retains drafts and blocks ${unavailable}`, async () => {
			const previousId = currentId;
			currentId = `${previousId}-unavailable`;
			init([], { meta: { ...meta, id: currentId, permissionState: { status: unavailable === "policy" ? "initializing" : "ready" } } }, unavailable === "missing-context" ? null : unavailable === "stale-context" ? previousId : currentId);
			draft("Retain this unavailable draft");
			await updated();
			for (const selector of [".send", ".send-options"]) {
				const button = element<VscodeButton>(selector);
				check(button.checkVisibility() && button.disabled, `Unavailable session did not disable ${selector}`);
				button.click();
			}
			check(!element(".busy-send-chooser").checkVisibility(), "Unavailable session opened Send options");
			element<VscodeTextarea>(".input").wrappedElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, composed: true, cancelable: true }));
			noSubmission();
			check(element<VscodeTextarea>(".input").value === "Retain this unavailable draft", "Unavailable session lost its draft");
		});
	}

	for (const status of ["idle", "working", "stopped"] as const) {
		run(`Close session: final menu action remains keyboard reachable while ${status}`, async () => {
			send({ type: "meta", meta: { ...meta, id: currentId, status } });
			const disclosure = element<HTMLDetailsElement>(".session-menu");
			disclosure.open = true;
			disclosure.dispatchEvent(new Event("toggle"));
			const menu = element(".menu");
			await updated();
			const buttons = [...menu.querySelectorAll<VscodeButton>("vscode-button")];
			const close = buttons.at(-1)!;
			check(close.textContent === "Close session", "Close session must end the menu");
			check(!buttons.some(button => button.textContent === "Open host log"), "diagnostic file action must not appear");
			menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }));
			check(document.activeElement === buttons[0], "Home must focus the first menu action");
			buttons[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
			check(document.activeElement === close, "ArrowUp from the first menu action must wrap to Close session");
			menu.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
			check(document.activeElement === close, "End must focus Close session");
			close.click();
			check(!document.querySelector(".menu"), "Selecting Close session must dismiss the menu");
			// Getting real DOM focus may also report that the chat was focused; it is not a menu action.
			const actions = posts.filter(post => post.type !== "chatFocused");
			check(actions.length === 1 && actions[0]?.type === "command" && actions[0]?.name === "closeSession",
				`Close must request only chat closure, not stop or deletion: ${JSON.stringify(actions)}`);
		});
	}

	const activityRow = ".transcript > .transcript-activity";
	const workingSpinner = `${activityRow} .pilot-spinner`;
	const workingLabel = `${workingSpinner} > span:last-child`;
	function workingLabelIs(expected: string): boolean {
		const spinners = document.querySelectorAll(workingSpinner);
		const label = spinners[0]?.querySelector(":scope > span:last-child");
		return spinners.length === 1 && label?.checkVisibility() === true && label.textContent === expected
			&& spinners[0].querySelector(".pilot-spinner-frame")?.checkVisibility() === true;
	}
	const thinkingMessage = (thinking: string) => ({ role: "assistant", content: [{ type: "thinking", summary: true, thinking }] });
	run("agent_start: Working stays at the transcript tail and elapsed appears in the footer only after a start time", () => {
		send({ type: "state", state: { ...baseState, isStreaming: true } });
		check(!document.querySelector(".footer .elapsed"), "Busy state without a start time showed elapsed time");
		event({ type: "agent_start" });
		const activity = element(activityRow);
		check(activity === element(".transcript").lastElementChild && document.querySelectorAll(".transcript-activity").length === 1, "Expected one activity row at the transcript tail");
		check(text(workingLabel) === "Working...", "The activity row did not show Working");
		check(element(".footer .elapsed").checkVisibility() && /^\d+s$/.test(text(".footer .elapsed")), "The footer did not show elapsed time in seconds");
		check(!document.querySelector(".transcript .elapsed"), "Elapsed time appeared in the transcript");
		check(!document.querySelector(".footer .pilot-spinner") && !text(".footer").includes("Working..."), "Working remained in the footer");
		check(rows() === 0, "Agent start duplicated transcript output");
		send({ type: "connection", connected: false });
		check(!document.querySelector(".footer .elapsed"), "Elapsed time remained visible after disconnecting during work");
	});
	run("Late assistant, tool and notice evidence stays above the only activity row", () => {
		const transcript = element(".transcript");
		event({ type: "agent_start" });
		const activity = element(activityRow);
		const assertTail = () => check(transcript.lastElementChild === activity && document.querySelectorAll(".transcript-activity").length === 1, "Activity was replaced, duplicated or moved above evidence");
		const reply = { role: "assistant", content: [{ type: "text", text: "Retain this streamed prefix." }] };
		event({ type: "message_update", messageId: "tail-reply", message: reply });
		const prose = element(".transcript > .msg.assistant");
		assertTail();

		const tool = { toolCallId: "tail-tool", toolName: "bash", args: { command: "echo tail" } };
		event({ type: "tool_execution_start", ...tool });
		assertTail();
		const toolSelector = '[data-tool-call-id="tail-tool"]';
		const disclosure = element<HTMLDetailsElement>(toolSelector);
		const toolRow = disclosure.closest("[data-row-key]");
		check(toolRow?.parentElement === transcript, "Running tool did not have a standalone transcript row");
		if (!disclosure.open) element(`${toolSelector} > summary`).click();
		flush();

		const { width, maxWidth } = transcript.style;
		try {
			transcript.style.width = "1200px";
			transcript.style.maxWidth = "none";
			const card = disclosure.getBoundingClientRect();
			const glyph = element(`${activityRow} .pilot-spinner-frame`).getBoundingClientRect();
			check(card.width > 980, "The card must be wider than the centered composer");
			check(Math.abs(glyph.left - card.left) < 1 && Math.abs(glyph.left - prose.getBoundingClientRect().left) < 1, "The spinner must start at the tool and assistant card edge in a wide transcript");
		} finally {
			Object.assign(transcript.style, { width, maxWidth });
		}

		event({ type: "notice", level: "warning", message: "Late warning" });
		const notice = element(".transcript > .notice.warning");
		check(notice.compareDocumentPosition(activity) & Node.DOCUMENT_POSITION_FOLLOWING && notice.textContent?.includes("Late warning"), "Late notice was not inserted before activity");
		check(toolRow.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING, "The notice must follow the still-running tool");
		event({ type: "message_end", messageId: "tail-reply", message: reply });
		event({ type: "tool_execution_end", ...tool, result: { content: [{ type: "text", text: "Retained tool output" }] } });
		check(notice.compareDocumentPosition(toolRow) & Node.DOCUMENT_POSITION_FOLLOWING, "Completed standalone tool did not move below the intervening notice");
		assertTail();
		event({ type: "session_settled" });
		check(!document.querySelector(activityRow) && [...transcript.querySelectorAll(':scope > [data-row-key]')].at(-1) === toolRow, "Settlement removed or displaced the promoted tool");
		check(element(".transcript > .msg.assistant") === prose && prose.textContent?.includes("Retain this streamed prefix."), "Late evidence or settlement replaced the streamed reply");
		check(element(toolSelector) === disclosure && disclosure.open, "Late evidence or settlement replaced the reader's open tool disclosure");
		includes(`${toolSelector} .tool-output`, "Retained tool output");
	});
	for (const following of [true, false]) {
		run(`Activity appearance, reflow and disappearance ${following ? "keep following the tail" : "preserve a paused viewport"}`, () => {
			const transcript = element(".transcript");
			const follow = element<HTMLButtonElement>('button[aria-label="Follow output"]');
			const { height, flex, width } = transcript.style;
			const tailGap = () => transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop;
			try {
				transcript.style.height = "180px";
				transcript.style.width = "300px";
				transcript.style.flex = "none";
				const history = Array.from({ length: 24 }, (_, i) => `Historical paragraph ${i + 1}.`).join("\n\n");
				event({ type: "message_end", messageId: "scroll-history", message: { role: "assistant", content: [{ type: "text", text: history }] } });
				check(transcript.scrollTop > 100 && tailGap() <= 1, "Fixture must start with a scrollable followed transcript");
				if (!following) {
					follow.click();
					transcript.scrollTop = 40;
					transcript.dispatchEvent(new Event("scroll"));
				}
				const pausedTop = transcript.scrollTop;
				const assertViewport = (change: string) => {
					check(follow.getAttribute("aria-pressed") === String(following), `${change} changed the Follow output setting`);
					check(following ? tailGap() <= 1 : transcript.scrollTop === pausedTop && tailGap() > 1, `${change} moved the viewport incorrectly`);
				};
				const idleHeight = transcript.scrollHeight;
				event({ type: "agent_start" });
				check(element(activityRow).checkVisibility() && transcript.scrollHeight > idleHeight, "Working did not extend the transcript");
				assertViewport("Activity appearance");

				send({ type: "state", state: { ...baseState, isStreaming: true, isCompacting: true } });
				const summary = "Checking the retained project evidence. ".repeat(12).trimEnd();
				event({ type: "message_update", messageId: "wrapping-summary", message: thinkingMessage(summary) });
				const compactHeight = document.querySelector<HTMLElement>(activityRow)?.offsetHeight ?? 0;
				const maskedHeight = transcript.scrollHeight;
				// Unmask the summary without appending or changing any evidence.
				send({ type: "state", state: { ...baseState, isStreaming: true, isCompacting: false } });
				check(text(workingLabel) === `${summary}..` && element(activityRow).offsetHeight > compactHeight && transcript.scrollHeight > maskedHeight, "The revealed summary did not wrap and extend activity");
				assertViewport("Activity reflow");

				event({ type: "session_settled" });
				check(!document.querySelector(activityRow) && transcript.scrollHeight < maskedHeight, "Settlement did not remove the activity height");
				assertViewport("Activity disappearance");
			} finally {
				Object.assign(transcript.style, { height, width, flex });
			}
		});
	}
	run("Follow output preserves a reader's position when off and tracks new flat task rows when on", () => {
		const transcript = element(".transcript");
		const follow = element<HTMLButtonElement>('button[aria-label="Follow output"]');
		const { height, flex, width } = transcript.style;
		const atTail = () => transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop <= 1;
		const history = Array.from({ length: 24 }, (_, i) => `Historical paragraph ${i + 1}.`).join("\n\n");
		const rows = '.transcript > .sa-entry[data-agent-id="ScrollWorker"]';
		try {
			Object.assign(transcript.style, { height: "180px", width: "300px", flex: "none" });
			event({ type: "message_end", messageId: "reader-history", message: { role: "assistant", content: [{ type: "text", text: history }] } });
			event({ type: "subagent_lifecycle", payload: { id: "ScrollWorker", status: "started" } });
			check(atTail() && transcript.scrollTop > 100, "Fixture must start with a scrollable followed transcript");
			follow.click();
			transcript.scrollTop = 40;
			transcript.dispatchEvent(new Event("scroll"));
			const pausedTop = transcript.scrollTop;
			const pausedHeight = transcript.scrollHeight;
			event({ type: "subagent_event", payload: { id: "ScrollWorker", event: { type: "message_end", messageId: "paused", message: { role: "assistant", content: [{ type: "text", text: "Background output while the reader is above the tail" }] } } } });
			check(element(`${rows}[data-entry-id="message:assistant:paused"]`).checkVisibility() && transcript.scrollHeight > pausedHeight, "Paused transcript did not receive a new visible task row");
			check(follow.getAttribute("aria-pressed") === "false" && transcript.scrollTop === pausedTop && !atTail(), "A new task row moved the reader while Follow was off");
			follow.click();
			flush();
			check(atTail(), "Turning Follow back on did not return to the tail");
			const followedTop = transcript.scrollTop;
			event({ type: "subagent_event", payload: { id: "ScrollWorker", event: { type: "message_end", messageId: "followed", message: { role: "assistant", content: [{ type: "text", text: "More background output at the followed tail" }] } } } });
			check(element(`${rows}[data-entry-id="message:assistant:followed"]`).checkVisibility() && follow.getAttribute("aria-pressed") === "true" && transcript.scrollTop > followedTop && atTail(), "Follow did not track an appended task row");
		} finally {
			Object.assign(transcript.style, { height, width, flex });
		}
	});
	run("Find counts transcript evidence but not the live Working label", async () => {
		event({ type: "agent_start" });
		const query = text(workingLabel);
		const search = element<VscodeTextfield>(".find-input");
		const previous = search.value;
		const openFind = async () => {
			window.getSelection()?.removeAllRanges();
			document.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
			flush();
			await settleFind();
		};
		try {
			search.value = query;
			await openFind();
			check(text(".find-status") === "No matches", "Find counted transient Working activity as evidence");
			event({ type: "message_end", messageId: "working-find-evidence", message: { role: "assistant", content: [{ type: "text", text: query }] } });
			await openFind();
			check(text(".find-status") === "1/1" && text(".transcript > .msg.assistant mark.current") === query, "Find did not count the matching transcript evidence exactly once");
			check(!element(activityRow).querySelector("mark") && text(workingLabel) === query, "Find highlighted or rewrote the Working label");
		} finally {
			element('.find-bar [aria-label="Close find"]').click();
			search.value = previous;
		}
	});
	const findEarlierButton = '.find-bar vscode-button[title="Render earlier messages so their matches can be shown"]';
	async function settleFind(awaitQuery = false): Promise<void> {
		for (let i = 0; i < 100; i++) {
			// A browser timer turn lets Find's own timer slices run; completion is checked below.
			const { promise, resolve } = Promise.withResolvers<void>();
			setTimeout(resolve, 0);
			await promise;
			flush();
			const button = element<VscodeButton>(findEarlierButton);
			const status = text('.find-status');
			if ((!awaitQuery || status) && !/^(Searching|Showing)/.test(status) && (!button.disabled || button.classList.contains('hidden'))) return;
		}
		throw new Error(`Find did not settle: query=${JSON.stringify(element<VscodeTextfield>(".find-input").value)}, status=${JSON.stringify(text(".find-status"))}`);
	}
	async function searchTranscript(query: string): Promise<void> {
		window.getSelection()?.removeAllRanges();
		element<VscodeTextfield>(".find-input").value = query;
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
		flush();
		await settleFind();
	}
	run("stopped Find restores the Conversation or the Session actions trigger without scrolling", async () => {
		const history = ["[Retained source](https://example.test/source)", ...Array.from({ length: 32 }, (_, i) => `Retained paragraph ${i}`)].join("\n\n");
		const messages = [{ role: "assistant", messageId: "stopped-find-history", content: history }];
		init([], { meta: { ...meta, id: currentId, status: "stopped" }, connected: false, messages });
		await updated();
		const transcript = element(".transcript");
		transcript.style.cssText = "height: 200px; flex: 0 0 200px;";
		const follow = element<HTMLButtonElement>('.header button[aria-label="Follow output"]');
		follow.click();
		transcript.scrollTop = 90;
		transcript.dispatchEvent(new Event("scroll"));
		flush();
		const op = (key: string, ctrlKey = false) => new KeyboardEvent("keydown", { key, ctrlKey, bubbles: true, composed: true, cancelable: true });
		const focused = () => document.activeElement;
		const menu = element<HTMLDetailsElement>(".session-menu");
		const trigger = element("summary", menu);
		const field = element<VscodeTextfield>(".find-input");
		const previous = field.value;
		field.value = "";
		try {
			if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
			check(focused() === document.body, "The keyboard opener must have no focusable control to restore");
			const top = transcript.scrollTop;
			check(top > 0, "The stopped fixture must be paused away from the top");
			document.dispatchEvent(op("f", true));
			await updated();
			check(focused() === field, "Ctrl+F did not focus Find in the stopped session");
			field.dispatchEvent(op("Escape"));
			flush();
			check(focused() === transcript && !element(".find-bar").checkVisibility() && Math.abs(transcript.scrollTop - top) <= 1, "Escape did not restore stopped Conversation focus without scrolling");
			const home = op("Home");
			transcript.dispatchEvent(home);
			flush();
			check(home.defaultPrevented && transcript.scrollTop < top, "Restored stopped Conversation focus did not permit Home navigation");
			transcript.scrollTop = top;
			transcript.dispatchEvent(new Event("scroll"));
			flush();
			trigger.focus({ preventScroll: true });
			menu.open = true;
			menu.dispatchEvent(new Event("toggle"));
			await updated();
			const find = [...menu.querySelectorAll<VscodeButton>("vscode-button")].find(button => button.querySelector(":scope > span")?.textContent === "Find in conversation");
			check(find, "Session actions did not expose Find in the stopped session");
			find.focus({ preventScroll: true });
			find.click();
			await updated();
			check(focused() === field, "Session actions did not focus Find in the stopped session");
			element<VscodeButton>('.find-bar [aria-label="Close find"]').click();
			flush();
			check(focused() === trigger && !element(".find-bar").checkVisibility() && Math.abs(transcript.scrollTop - top) <= 1, "Close did not restore the persistent Session actions trigger without scrolling");
			const source = element<HTMLAnchorElement>('.transcript a[data-url="https://example.test/source"]');
			transcript.scrollTop = 0;
			transcript.dispatchEvent(new Event("scroll"));
			flush();
			source.focus({ preventScroll: true });
			check(focused() === source, "The transcript link must be the actual Find opener");
			document.dispatchEvent(op("f", true));
			await updated();
			transcript.scrollTop = 200;
			transcript.dispatchEvent(new Event("scroll"));
			flush();
			const offscreenTop = transcript.scrollTop;
			check(source.isConnected && source.getBoundingClientRect().bottom <= transcript.getBoundingClientRect().top, "Find opener must remain connected but clipped by the transcript scrollport");
			field.dispatchEvent(op("Escape"));
			flush();
			check(focused() === transcript && Math.abs(transcript.scrollTop - offscreenTop) <= 1,
				"Dismissal tried to restore an offscreen opener instead of focusing Conversation in place");
		} finally {
			if (element(".find-bar").checkVisibility()) element('.find-bar [aria-label="Close find"]').click();
			field.value = previous;
			transcript.removeAttribute("style");
		}
	}, false);
	run("stopped Find does not restore focus to a line clipped by its inline diff", async () => {
		const toolCallId = "stopped-find-diff";
		const path = "/project/find.ts";
		const transcript = element(".transcript");
		const field = element<VscodeTextfield>(".find-input");
		const previous = field.value;
		const key = (name: string, ctrlKey = false) => new KeyboardEvent("keydown", { key: name, ctrlKey, bubbles: true, composed: true, cancelable: true });
		const result = { content: [], details: { diff: Array.from({ length: 40 }, (_, i) => `+${i + 1}|Added line ${i + 1}`).join("\n") } };
		transcript.style.cssText = "height: 280px; flex: 0 0 280px;";
		try {
			event({ type: "tool_execution_start", toolCallId, toolName: "edit", args: { path } });
			event({ type: "tool_execution_end", toolCallId, toolName: "edit", result });
			send({ type: "meta", meta: { ...meta, id: currentId, status: "stopped" } });
			const card = element<HTMLDetailsElement>(`[data-tool-call-id="${toolCallId}"]`);
			if (!card.open) element(":scope > summary", card).click();
			await updated();
			flush();
			const pane = element(".diff", card);
			pane.style.maxHeight = "80px";
			const opener = element<HTMLButtonElement>('.diff-open-line[aria-label="Open at line 3"]', pane);
			const follow = element<HTMLButtonElement>('.header button[aria-label="Follow output"]');
			if (follow.ariaPressed === "true") follow.click();
			await updated();
			// Use the browser's normal focus scrolling to reveal the actual opener first.
			opener.focus();
			flush();
			const focused = () => document.activeElement;
			check(focused() === opener && isHit(opener), `The initial diff opener is not visible: card open=${card.open}; ${boxDetails(opener)}; ${boxDetails(pane)}; ${boxDetails(transcript)}; offsets=${pane.scrollTop}/${transcript.scrollTop}`);
			field.value = "";
			document.dispatchEvent(key("f", true));
			await updated();
			pane.scrollTop += opener.getBoundingClientRect().bottom - pane.getBoundingClientRect().top + 2;
			const innerTop = pane.scrollTop;
			const outerTop = transcript.scrollTop;
			const bounds = opener.getBoundingClientRect();
			check(bounds.bottom <= pane.getBoundingClientRect().top && bounds.top >= transcript.getBoundingClientRect().top && bounds.bottom <= transcript.getBoundingClientRect().bottom && !isHit(opener, bounds),
				`The diff opener must be clipped by the diff but still geometrically within Conversation: ${boxDetails(opener)}; ${boxDetails(pane)}; ${boxDetails(transcript)}; offsets=${innerTop}/${outerTop}`);
			field.dispatchEvent(key("Escape"));
			flush();
			check(focused() === transcript && isHit(transcript) && Math.abs(transcript.scrollTop - outerTop) <= 1 && pane.scrollTop === innerTop,
				`Find dismissal restored an invisible diff line or moved a scrollport: active=${focused()?.outerHTML.slice(0, 100)}; offsets=${pane.scrollTop}/${transcript.scrollTop}, expected ${innerTop}/${outerTop}; ${boxDetails(transcript)}`);
		} finally {
			if (element(".find-bar").checkVisibility()) element('.find-bar [aria-label="Close find"]').click();
			field.value = previous;
			transcript.removeAttribute("style");
		}
	});
	run("open transcript dates and Find update at midnight and on wake in place", async () => {
		const realNow = Date.now;
		const chatWindow: Window = window;
		const realTimeout = chatWindow.setTimeout;
		let now = new Date(2026, 10, 30, 23, 58).getTime();
		const before = now;
		const dateText = new Date(before).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
		const transcript = element(".transcript");
		const field = element<VscodeTextfield>(".find-input");
		const previous = field.value;
		let midnight: (() => void) | undefined;
		async function typeQuery(value: string): Promise<void> {
			await field.updateComplete;
			field.wrappedElement.value = value;
			field.wrappedElement.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true }));
			await settleFind(true);
		}
		Date.now = () => now;
		chatWindow.setTimeout = (handler, delay, ...args) => {
			const id = realTimeout.call(chatWindow, handler, delay, ...args);
			if (delay === 120_000 && typeof handler === "function") midnight = () => { chatWindow.clearTimeout(id); handler(...args); };
			return id;
		};
		transcript.style.cssText = "height: 200px; flex: 0 0 200px;";
		try {
			window.dispatchEvent(new Event("focus"));
			const follow = element<HTMLButtonElement>('.header button[aria-label="Follow output"]');
			if (follow.ariaPressed === "true") follow.click();
			event({ type: "message_end", messageId: "before-midnight", message: { role: "user", timestamp: before, content: "Before midnight" } });
			event({ type: "message_end", messageId: "rollover-reply", message: { role: "assistant", content: Array.from({ length: 20 }, (_, i) => `Retained answer paragraph ${i}`).join("\n\n") } });
			await searchTranscript("Today");
			const heading = element(".day-sep");
			const message = element('[data-row-key="root:before-midnight"]');
			check(text(".find-status") === "1/1" && heading.getAttribute("aria-label") === `Today · ${dateText}`, `Expected a visible, named and searchable Today divider: date=${heading.getAttribute("aria-label")}, Find=${text(".find-status")}`);
			transcript.scrollTop = 25;
			transcript.dispatchEvent(new Event("scroll"));
			flush();
			const scroll = transcript.scrollTop;
			const top = message.getBoundingClientRect().top;
			now = new Date(2026, 11, 1, 0, 0, 1).getTime();
			check(midnight, "No calendar rollover was scheduled at local midnight");
			midnight();
			flush();
			await settleFind();
			check(heading === element(".day-sep") && heading.textContent === `Yesterday · ${dateText}` && heading.getAttribute("aria-label") === heading.textContent, "Midnight did not relabel the existing divider before the next prompt");
			check(text(".find-status") === "No matches" && message === element('[data-row-key="root:before-midnight"]') && transcript.scrollTop === scroll && Math.abs(message.getBoundingClientRect().top - top) <= 1, "Midnight left a stale Find hit, replaced the message or moved the paused anchor");
			event({ type: "message_end", messageId: "after-midnight", message: { role: "user", timestamp: now, content: "After midnight" } });
			await typeQuery("Today");
			const currentDate = () => transcript.querySelector(".day-sep mark.current");
			check(text(".find-status") === "1/1" && currentDate()?.closest(".day-sep")?.getAttribute("data-day") === "2026-12-01",
				`Find did not distinguish the new day from yesterday: query=${field.value}, status=${text(".find-status")}, hit=${currentDate()?.parentElement?.textContent}`);
			await typeQuery(dateText);
			const hit = currentDate();
			const revisitedHeading = hit?.closest(".day-sep");
			// Find may virtualize the first divider while revealing the second day.
			check(revisitedHeading && revisitedHeading.getAttribute("data-row-key") === "day:root:before-midnight" && revisitedHeading.getAttribute("data-day") === "2026-11-30" &&
				revisitedHeading.getAttribute("aria-label") === `Yesterday · ${dateText}` && hit?.textContent === dateText && text(".find-status") === "1/1",
				`The original calendar date stopped being searchable after midnight: query=${field.value}, expected=${dateText}, status=${text(".find-status")}, hit=${hit?.textContent}, row=${revisitedHeading?.getAttribute("data-row-key")}, date=${revisitedHeading?.getAttribute("aria-label")}, scroll=${transcript.scrollTop}`);
			const wakeScroll = transcript.scrollTop;
			now = new Date(2026, 11, 2, 8).getTime();
			window.dispatchEvent(new Event("focus"));
			flush();
			await settleFind();
			const wakeHit = currentDate();
			check(wakeHit?.closest(".day-sep") === revisitedHeading && wakeHit.textContent === dateText && revisitedHeading.textContent === dateText &&
				revisitedHeading.getAttribute("aria-label") === dateText && text(".find-status") === "1/1" && Math.abs(transcript.scrollTop - wakeScroll) <= 1,
				`Wake did not update the mounted date and preserve its Find hit and position: date=${revisitedHeading.textContent}, status=${text(".find-status")}, scroll=${transcript.scrollTop}, expected ${wakeScroll}`);
		} finally {
			Date.now = realNow;
			chatWindow.setTimeout = realTimeout;
			if (element(".find-bar").checkVisibility()) element('.find-bar [aria-label="Close find"]').click();
			field.value = previous;
			transcript.removeAttribute("style");
			window.dispatchEvent(new Event("focus"));
		}
	});
	run("Jump to Start merges only touching same-day transcript pages without moving a paused prompt", async () => {
		const generation = 91;
		const token = (index: number) => `date-pages/${generation}/${index}/0/${index + 1}`;
		const page = (first: number, last: number): ChatTranscriptPage => ({
			generation, watermark: 0, offset: first, rootCount: 10, anchor: token(first), supportsOldest: true,
			before: first > 0 ? token(first) : null, after: last < 9 ? token(last) : null,
			messages: Array.from({ length: last - first + 1 }, (_, step) => {
				const index = first + step;
				const date = index < 5 ? new Date(2026, 10, 30, 12, index) : new Date(2026, 11, 1, 12, index);
				return { role: "user", messageId: `date-page-${index}`, timestamp: date.getTime(), content: `Dated retained prompt ${index}` };
			}),
			subagents: [], runtimeEvents: [],
		});
		const transcript = element(".transcript");
		const start = element<VscodeButton>('[aria-label="Jump to start"]');
		const field = element<VscodeTextfield>(".find-input");
		const previous = field.value;
		const november = new Date(2026, 10, 30, 12).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
		const prompt = (index: number) => element(`[data-row-key="root:date-page-${index}"]`);
		const headings = () => [...transcript.querySelectorAll<HTMLElement>(".day-sep")].map(row => row.getAttribute("data-day")).join(", ");
		async function request(before: string | null, direction: "older" | "newer" | "oldest", since = 0) {
			for (let i = 0; i < 10; i++) {
				await updated();
				flush();
				const found = posts.slice(since).find(post => post.type === "requestTranscriptPage" && post.generation === generation && post.before === before && (post.direction ?? "older") === direction);
				if (found) return found;
			}
			throw new Error(`Missing ${direction} transcript request for ${before}`);
		}
		const reply = (pending: Record<string, unknown>, loaded: ChatTranscriptPage | null) => send({ type: "transcriptPage", generation, requestId: pending.requestId, page: loaded });
		transcript.style.cssText = "height: 160px; flex: 0 0 160px;";
		try {
			init([], { transcriptPage: page(8, 9) });
			// An unavailable background request should not prevent loading the opposite side of the gap.
			reply(await request(token(8), "older"), null);
			const since = posts.length;
			const discovery = searchTranscript(november);
			reply(await request(token(8), "older", since), page(4, 7));
			await discovery;
			check(text(".find-status") === "Matches in earlier messages" && !transcript.querySelector('.day-sep[data-day="2026-11-30"]'),
				"Find did not discover the stable calendar date in an unloaded page without mounting it");
			element('.find-bar [aria-label="Close find"]').click();
			start.click();
			flush();
			reply(await request(null, "oldest"), page(0, 1));
			const firstNewer = await request(token(1), "newer");
			const anchor = prompt(0);
			const top = anchor.getBoundingClientRect().top;
			reply(firstNewer, page(2, 3));
			reply(await request(token(3), "newer"), page(4, 5));
			const bridge = await request(token(5), "newer");
			check(headings() === "2026-11-30, 2026-12-01, 2026-12-01", "Contiguous pages duplicated a same-day heading, or merged headings across midnight or an unloaded gap");
			check(anchor === prompt(0) && Math.abs(anchor.getBoundingClientRect().top - top) <= 1, "Appending same-day pages moved or replaced the paused prompt");
			reply(bridge, page(6, 8));
			await updated();
			flush();
			check(!transcript.querySelector('[data-row-key="transcript:earlier-gap"]') && headings() === "2026-11-30, 2026-12-01", "Closing the gap did not merge its same-day headings");
			check(anchor === prompt(0) && Math.abs(anchor.getBoundingClientRect().top - top) <= 1, "Closing the gap moved or replaced the paused prompt");
			await searchTranscript(november);
			check(text(".find-status") === "1/1" && text('.day-sep[data-day="2026-11-30"] mark.current') === november,
				"The joined, loaded range did not highlight the same stable date exactly once");
		} finally {
			if (element(".find-bar").checkVisibility()) element('.find-bar [aria-label="Close find"]').click();
			field.value = previous;
			transcript.removeAttribute("style");
		}
	}, false);
	run("Find and the transcript gap announce paging failures only for their own actions", async () => {
		const generation = 99;
		const token = (index: number) => `find-feedback/${generation}/${index}/0/${index + 1}`;
		const needle = "Unloaded archive match";
		const page = (first: number, last: number): ChatTranscriptPage => ({
			generation, watermark: 0, rootCount: 10, offset: first, anchor: token(first), supportsOldest: true,
			before: first ? token(first) : null, after: last < 9 ? token(last) : null,
			messages: Array.from({ length: last - first + 1 }, (_, step) => ({ role: "user", messageId: `find-feedback-${first + step}`, content: first + step === 4 ? needle : `Retained prompt ${first + step}` })),
			subagents: [], runtimeEvents: [],
		});
		const transcript = element(".transcript");
		const field = element<VscodeTextfield>(".find-input");
		const previous = field.value;
		async function reply(before: string | null, direction: "older" | "newer" | "oldest", loaded: ChatTranscriptPage | null, since = 0) {
			for (let i = 0; i < 10; i++) {
				await updated();
				flush();
				const request = posts.slice(since).find(post => post.type === "requestTranscriptPage" && post.generation === generation && post.before === before && (post.direction ?? "older") === direction);
				if (!request) continue;
				send({ type: "transcriptPage", generation, requestId: request.requestId, page: loaded });
				await updated();
				flush();
				return;
			}
			throw new Error(`Missing ${direction} transcript request for ${before}`);
		}
		transcript.style.cssText = "height: 120px; flex: 0 0 120px;";
		try {
			init([], { transcriptPage: page(8, 9) });
			await reply(token(8), "older", null);
			element('[aria-label="Jump to start"]').click();
			await reply(null, "oldest", page(0, 1));
			await reply(token(1), "newer", null);
			const gap = element<HTMLButtonElement>('[data-row-key="transcript:earlier-gap"]');
			const gapLabel = gap.textContent;
			const globalLabel = text(globalAnnouncementSelector);
			let since = posts.length;
			const discovery = searchTranscript(needle);
			await reply(token(8), "older", page(6, 7), since);
			await reply(token(6), "older", page(4, 5), since);
			await discovery;
			const show = element<VscodeButton>(findEarlierButton);
			check(show.checkVisibility() && !show.disabled && show.textContent === "Show earlier page", "Find did not offer to show the page before the archive match");
			since = posts.length;
			show.click();
			await reply(token(8), "older", null, since);
			await settleFind();
			check(text('.find-status[aria-live="polite"]') === "Unable to show earlier messages. Try again." && !show.disabled && gap.textContent === gapLabel && text(globalAnnouncementSelector) === globalLabel,
				"A failed Find page did not leave retry feedback solely in Find");
			element('.find-bar [aria-label="Close find"]').click();
			transcript.scrollTop = transcript.scrollHeight;
			transcript.dispatchEvent(new Event("scroll"));
			flush();
			since = posts.length;
			gap.click();
			await reply(token(8), "older", null, since);
			check(gap.textContent === "Transcript history unavailable. Try again." && text(globalAnnouncementSelector) === "Transcript history is unavailable. Try again.",
				"A failed gap activation did not report retry feedback on the gap and announce it");
		} finally {
			if (element(".find-bar").checkVisibility()) element('.find-bar [aria-label="Close find"]').click();
			field.value = previous;
			transcript.removeAttribute("style");
		}
	}, false);
	run("replacement paging joins retained date ranges only after a page proves overlap", async () => {
		const original = 97;
		const replacement = 98;
		const token = (generation: number, index: number) => `date-replacement/${generation}/${index}/0/${index + 1}`;
		const date = new Date(2026, 11, 1, 12);
		const label = date.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });
		const page = (generation: number, first: number, last: number): ChatTranscriptPage => ({
			generation, watermark: 0, rootCount: 9, offset: first, anchor: token(generation, first), supportsOldest: true,
			before: first ? token(generation, first) : null, after: last < 8 ? token(generation, last) : null,
			messages: Array.from({ length: last - first + 1 }, (_, step) => ({ role: "user", messageId: `replacement-date-${first + step}`, timestamp: date.getTime() + first + step, content: `Replacement date prompt ${first + step}` })),
			subagents: [], runtimeEvents: [],
		});
		const transcript = element(".transcript");
		const field = element<VscodeTextfield>(".find-input");
		const previous = field.value;
		const gap = '[data-row-key="transcript:earlier-gap"]';
		const prompt = (index: number) => element(`[data-row-key="root:replacement-date-${index}"]`);
		const headings = () => transcript.querySelectorAll('.day-sep[data-day="2026-12-01"]').length;
		const requested = (generation: number, before: string | null, direction: "older" | "oldest") => posts.find(post => post.type === "requestTranscriptPage" && post.generation === generation && post.before === before && (post.direction ?? "older") === direction);
		async function request(generation: number, before: string | null, direction: "older" | "oldest", click?: string) {
			await updated();
			flush();
			if (click && !requested(generation, before, direction)) element(click).click();
			for (let i = 0; i < 10; i++) {
				const pending = requested(generation, before, direction);
				if (pending) return pending;
				await updated();
				flush();
			}
			throw new Error(`Missing ${direction} date request for ${before}`);
		}
		const reply = (pending: Record<string, unknown>, loaded: ChatTranscriptPage | null) => send({ type: "transcriptPage", generation: pending.generation, requestId: pending.requestId, page: loaded });
		transcript.style.cssText = "height: 260px; flex: 0 0 260px;";
		try {
			init([], { transcriptPage: page(original, 5, 8) });
			reply(await request(original, token(original, 5), "older"), null);
			element('[aria-label="Jump to start"]').click();
			reply(await request(original, null, "oldest"), page(original, 0, 3));
			await updated();
			flush();
			const anchor = prompt(0);
			const originalLater = prompt(5);
			const top = anchor.getBoundingClientRect().top;
			check(headings() === 2, "Same-day ranges were joined across the original unloaded prompt");
			init([], { transcriptPage: page(replacement, 5, 8) });
			const overlapping = await request(replacement, token(replacement, 5), "older", gap);
			check(headings() === 2, "Changing index generation joined two unproven date ranges");
			reply(overlapping, page(replacement, 1, 4));
			reply(await request(replacement, token(replacement, 1), "older", ".transcript > button.earlier-btn"), page(replacement, 0, 0));
			await updated();
			flush();
			check(headings() === 1 && !transcript.querySelector(gap) && prompt(4).isConnected, "Replacement paging reached the retained head but kept a duplicate date boundary");
			check(prompt(0) === anchor && Math.abs(anchor.getBoundingClientRect().top - top) <= 1 && prompt(5) === originalLater,
				"Joining replacement history moved the paused anchor or replaced retained prompts");
			await searchTranscript(label);
			check(text(".find-status") === "1/1" && text(".day-sep mark.current") === label, "Find counted the joined date boundary more than once");
		} finally {
			if (element(".find-bar").checkVisibility()) element('.find-bar [aria-label="Close find"]').click();
			field.value = previous;
			transcript.removeAttribute("style");
		}
	}, false);
	run("manual earlier paging announces failure, retries at the paused anchor and ignores a superseded reply", async () => {
		const original = 92;
		const replacement = 93;
		const cursor = (generation: number, index: number) => `manual-earlier/${generation}/${index}/0/${index + 1}`;
		const page = (generation: number, first: number, last: number): ChatTranscriptPage => ({
			generation, watermark: 0, rootCount: 10, offset: first, anchor: cursor(generation, first),
			before: first ? cursor(generation, first) : null, after: last < 9 ? cursor(generation, last) : null,
			messages: Array.from({ length: last - first + 1 }, (_, step) => {
				const index = first + step;
				return { role: "user", messageId: `manual-earlier-${generation}-${index}`, timestamp: new Date(2026, 11, 1, generation - 90, index).getTime(), content: `Retained prompt ${generation}:${index}` };
			}),
			subagents: [], runtimeEvents: [],
		});
		const transcript = element(".transcript");
		const button = () => element<VscodeButton>(".transcript > .earlier-btn:not([data-row-key])");
		const status = () => element('.transcript > .earlier-status[role="status"][aria-live="polite"]');
		const promptSelector = (generation: number, index: number) => `[data-row-key="root:manual-earlier-${generation}-${index}"]`;
		async function request(generation: number, index: number, since = 0) {
			for (let i = 0; i < 10; i++) {
				await updated();
				flush();
				const pending = posts.slice(since).find(post => post.type === "requestTranscriptPage" && post.generation === generation && post.before === cursor(generation, index) && !post.direction);
				if (pending) return pending;
			}
			throw new Error(`Missing older request for ${generation}:${index}`);
		}
		async function reply(pending: Record<string, unknown>, loaded: ChatTranscriptPage | null): Promise<void> {
			send({ type: "transcriptPage", generation: pending.generation, requestId: pending.requestId, page: loaded });
			await updated();
			flush();
		}
		transcript.style.cssText = "height: 160px; flex: 0 0 160px;";
		try {
			init([], { transcriptPage: page(original, 6, 9) });
			await reply(await request(original, 6), null);
			check(!status().textContent && !button().disabled, "Background failure must not announce a manual error or disable the fallback");
			element<HTMLButtonElement>(".follow-output").click();
			const anchor = element(promptSelector(original, 6));
			transcript.scrollTop += anchor.getBoundingClientRect().top - transcript.getBoundingClientRect().top + 1;
			transcript.dispatchEvent(new Event("scroll"));
			flush();
			const top = anchor.getBoundingClientRect().top;
			let since = posts.length;
			button().click();
			const failed = await request(original, 6, since);
			check(button().disabled, "The user-initiated earlier request did not enter its pending state");
			await reply(failed, null);
			const failure = "Earlier messages are unavailable. Try again.";
			const announcements = [...document.querySelectorAll('[role="status"]')].filter(region => region.textContent?.includes(failure));
			check(status().previousElementSibling === button() && status().checkVisibility() && status().textContent === failure && announcements.length === 1 && announcements[0] === status() && !button().disabled,
				"Only the initiating earlier control must announce the unavailable page and stay retryable");
			since = posts.length;
			button().click();
			await reply(await request(original, 6, since), page(original, 3, 5));
			check(element(promptSelector(original, 6)) === anchor && Math.abs(anchor.getBoundingClientRect().top - top) <= 1,
				"Retrying earlier paging moved or replaced the paused prompt");
			check(element(promptSelector(original, 3)).isConnected && !status().textContent && transcript.querySelectorAll(".day-sep").length === 1,
				"A successful retry did not clear the local failure and join the same-day seam between initially loaded and newly loaded rows");

			await reply(await request(original, 3), null);
			since = posts.length;
			button().click();
			const superseded = await request(original, 3, since);
			send({ type: "reset", conversationId: currentId, state: baseState, messages: [], inflight: null, runningTools: [], changes: [], diffGeneration: 0,
				inlineDiffSources: [], presentation: { statuses: {}, widgets: {} }, subagents: [], transcriptPage: page(replacement, 6, 9) });
			await reply(await request(replacement, 6), null);
			const restored = element(promptSelector(replacement, 6));
			check(!button().disabled && !status().textContent, "A superseded manual request kept the replacement control disabled or left a failure notice");
			since = posts.length;
			button().click();
			const fresh = await request(replacement, 6, since);
			await reply(superseded, page(original, 0, 2));
			check(element(promptSelector(replacement, 6)) === restored && !document.querySelector(promptSelector(original, 0)) && button().disabled && !status().textContent,
				"A late page from the old generation changed replacement history or its active earlier request");
			await reply(fresh, page(replacement, 3, 5));
			check(element(promptSelector(replacement, 3)).isConnected && !button().disabled && !status().textContent,
				"The replacement generation could not complete its own earlier request");
		} finally { transcript.removeAttribute("style"); }
	}, false);
	run("reconnect orders missed tail prompts before the retained date boundary without duplicating it", async () => {
		const generation = 94;
		const cursor = (index: number) => `reconnect-days/${generation}/${index}/0/${index + 1}`;
		const sunday = { role: "user", messageId: "reconnect-middle", timestamp: new Date(2026, 10, 29, 12).getTime(), content: "Paused middle prompt" };
		const monday = { role: "user", messageId: "reconnect-monday", timestamp: new Date(2026, 10, 30, 12).getTime(), content: "Missed Monday prompt" };
		const tuesday = { role: "user", messageId: "reconnect-tuesday", timestamp: new Date(2026, 11, 1, 12).getTime(), content: "Retained Tuesday prompt" };
		const transcript = element(".transcript");
		transcript.style.cssText = "height: 160px; flex: 0 0 160px;";
		try {
			init([], { transcriptPage: { generation, watermark: 0, rootCount: 100, offset: 40, anchor: cursor(40), before: cursor(40), after: cursor(40), messages: [sunday], subagents: [], runtimeEvents: [] } });
			const follow = element<HTMLButtonElement>(".follow-output");
			if (follow.ariaPressed === "true") follow.click();
			event({ type: "message_end", messageId: tuesday.messageId, message: tuesday });
			transcript.scrollTop = 0;
			transcript.dispatchEvent(new Event("scroll"));
			flush();
			const anchor = element('[data-row-key="root:reconnect-middle"]');
			const retained = element('[data-row-key="root:reconnect-tuesday"]');
			const top = anchor.getBoundingClientRect().top;
			init([], { transcriptPage: { generation, watermark: 0, rootCount: 100, offset: 98, anchor: cursor(98), before: cursor(98), after: null, messages: [monday, tuesday], subagents: [], runtimeEvents: [] } });
			await updated();
			flush();
			const next = { ...tuesday, messageId: "reconnect-tuesday-next", timestamp: tuesday.timestamp + 60_000, content: "Next Tuesday prompt" };
			event({ type: "message_end", messageId: next.messageId, message: next });
			const order = [...transcript.querySelectorAll<HTMLElement>('.day-sep, [data-row-key^="root:reconnect-"]')].map(row => row.dataset.day ?? row.dataset.rowKey?.replace("root:reconnect-", ""));
			check(order.join(", ") === "2026-11-29, middle, 2026-11-30, monday, 2026-12-01, tuesday, tuesday-next", `Reconnect did not preserve ordered, unique day boundaries: ${order.join(", ")}`);
			check(element('[data-row-key="root:reconnect-middle"]') === anchor && Math.abs(anchor.getBoundingClientRect().top - top) <= 1 && element('[data-row-key="root:reconnect-tuesday"]') === retained,
				"Reconnecting the tail moved the paused anchor or replaced the retained live prompt");
		} finally { transcript.removeAttribute("style"); }
	}, false);
	run("Find supersedes a pending page discovery on reset and can reveal a replacement match", async () => {
		const original = 95;
		const replacement = 96;
		const cursor = (generation: number, index: number) => `find-reset/${generation}/${index}/0/${index + 1}`;
		const staleNeedle = "Superseded archive phrase";
		const freshNeedle = "Replacement archive phrase";
		const page = (generation: number, index: number, content: string): ChatTranscriptPage => ({
			generation, watermark: 0, rootCount: 2, offset: index, anchor: cursor(generation, index),
			before: index ? cursor(generation, index) : null, after: index ? null : cursor(generation, index),
			messages: [{ role: "assistant", messageId: `find-reset-${generation}-${index}`, content }], subagents: [], runtimeEvents: [],
		});
		const field = element<VscodeTextfield>(".find-input");
		const previous = field.value;
		const open = (query: string) => {
			window.getSelection()?.removeAllRanges();
			field.value = query;
			document.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true }));
			flush();
		};
		const pendingFrom = (generation: number, since: number) => posts.slice(since).find(post => post.type === "requestTranscriptPage" && post.generation === generation && post.before === cursor(generation, 1));
		async function request(generation: number, since = 0) {
			for (let i = 0; i < 10; i++) {
				const pending = pendingFrom(generation, since);
				if (pending) return pending;
				await updated();
				flush();
			}
			throw new Error(`Find did not request an earlier page in generation ${generation}`);
		}
		const reply = (pending: Record<string, unknown>, loaded: ChatTranscriptPage | null) => send({ type: "transcriptPage", generation: pending.generation, requestId: pending.requestId, page: loaded });
		try {
			init([], { transcriptPage: page(original, 1, "Original latest evidence") });
			reply(await request(original), null);
			let since = posts.length;
			open(staleNeedle);
			const old = await request(original, since);
			check(text(".find-status").startsWith("Searching"), "The old Find request must still be pending before reset");
			since = posts.length;
			send({ type: "reset", conversationId: currentId, state: baseState, messages: [], inflight: null, runningTools: [], changes: [], diffGeneration: 0,
				inlineDiffSources: [], presentation: { statuses: {}, widgets: {} }, subagents: [], transcriptPage: page(replacement, 1, "Replacement latest evidence") });
			const warm = pendingFrom(replacement, since);
			if (warm) reply(warm, null);
			since = posts.length;
			open(freshNeedle);
			const fresh = await request(replacement, since);
			reply(old, page(original, 0, staleNeedle));
			await updated();
			check(element(".find-bar").checkVisibility() && text(".find-status").startsWith("Searching") && !document.querySelector('[data-row-key="root:find-reset-95-0"]'),
				"A late discovery from the old generation changed replacement Find status or mounted old evidence");
			const archived = page(replacement, 0, freshNeedle);
			reply(fresh, archived);
			await settleFind();
			const findPage = element<VscodeButton>(findEarlierButton);
			check(text(".find-status") === "Matches in earlier messages" && findPage.checkVisibility() && !findPage.disabled, "Replacement Find did not expose a usable history action");
			since = posts.length;
			findPage.click();
			reply(await request(replacement, since), archived);
			await settleFind();
			check(text(".find-status") === "1/1" && text('[data-row-key="root:find-reset-96-0"] mark.current') === freshNeedle && !findPage.checkVisibility(),
				"Replacement Find did not select the new archive match or clear its busy action");
		} finally {
			if (element(".find-bar").checkVisibility()) element('.find-bar [aria-label="Close find"]').click();
			field.value = previous;
		}
	}, false);
	run("tree selection identifies an already-retained row even without a stamped journal entry", () => {
		const at = new Date(2026, 11, 1, 12).getTime();
		const reply = { role: "assistant", content: "Identical wording on two response rows" };
		event({ type: "message_end", messageId: "selected-live-reply", message: { ...reply, timestamp: at } });
		event({ type: "message_end", messageId: "later-live-reply", message: { ...reply, timestamp: at + 1 } });
		const selected = element('[data-row-key="root:selected-live-reply"]');
		const later = element('[data-row-key="root:later-live-reply"]');
		const entryId = "recorded-tree-leaf";
		send({ type: "meta", meta: { ...meta, id: currentId, activeTreeEntry: { entryId } } });
		check(!document.querySelector(".tree-context-marker") && element(".tree-context-status").checkVisibility(), "An unresolved tree selection was attached to an arbitrary row");
		send({ type: "meta", meta: { ...meta, id: currentId, activeTreeEntry: { entryId, messageId: `assistant:${at}` } } });
		const marker = element(".tree-context-marker");
		check(marker.parentElement === selected && marker.textContent === "Active context selected here" && !later.querySelector(".tree-context-marker") && later.isConnected,
			"A verified tree selection did not identify the cached live row while preserving later retained evidence");
	});
	run("Find pages to deferred tool evidence without mounting the rest of history", async () => {
		const read = { toolCallId: "earlier-find-read", toolName: "read" };
		const sample = { toolCallId: "earlier-find-sample", toolName: "sample" };
		const preview = "retained provisional read needle";
		const final = "canonical read result needle";
		const result = "runtime result needle";
		const diagnostic = "retained diagnostic needle";
		const optOutArgs = "hidden tool argument needle";
		const optOutRaw = "hidden raw result needle";
		const receipt = "receipt metadata needle";
		const obsolete = "obsolete partial needle";
		const resultMessage = { role: "toolResult", ...read, content: [{ type: "text", text: final }] };
		toolEvidence();
		init([
			{ type: "tool_execution_start", ...read, args: { path: "earlier.txt" } },
			{ type: "tool_execution_update", ...read, partialResult: { content: [{ type: "text", text: obsolete }] } },
			{ type: "tool_stream_update", ...read, update: { delta: preview }, receipt },
			{ type: "tool_execution_end", ...read, result: { content: resultMessage.content } },
			{ type: "tool_execution_end", ...sample, isError: true, result: { content: [{ type: "text", text: result }], details: { errorMessage: diagnostic, raw: optOutRaw } } },
		], { messages: [
			...Array.from({ length: 170 }, (_, i) => ({ role: "user", content: `Old prompt ${i}` })),
			{ role: "user", content: "Find request" },
			{ role: "assistant", content: [
				{ type: "toolCall", id: read.toolCallId, name: read.toolName, arguments: { path: "earlier.txt", internal: optOutArgs } },
				{ type: "toolCall", id: sample.toolCallId, name: sample.toolName, arguments: {} },
			] },
			resultMessage,
			...Array.from({ length: 325 }, (_, i) => ({ role: "user", content: `Later prompt ${i}` })),
		] });
		const readCard = `[data-tool-call-id="${read.toolCallId}"]`;
		const sampleCard = `[data-tool-call-id="${sample.toolCallId}"]`;
		try {
			for (const excluded of [optOutArgs, optOutRaw, receipt, obsolete]) {
				await searchTranscript(excluded);
				check(text(".find-status") === "No matches" && !element(findEarlierButton).checkVisibility(), `Find counted noncanonical evidence: ${excluded}`);
			}
			for (const needle of [result, diagnostic, final, preview]) {
				await searchTranscript(needle);
				check(text(".find-status") === "Matches in earlier messages" && text(findEarlierButton) === "Show earlier page", `Find missed earlier tool evidence: ${needle}`);
				check(!document.querySelector(`${readCard}, ${sampleCard}, mark.find-hit`), "Searching mounted or highlighted an unrevealed page");
			}
			element<VscodeButton>(findEarlierButton).click();
			await settleFind();
			check(!document.querySelector(readCard), "Find loaded more than one earlier page");
			check(text(".find-status") === "Matches in earlier messages" && text(findEarlierButton) === "Show earlier matches", "Find lost the remaining match after paging");
			element<VscodeButton>(findEarlierButton).click();
			await settleFind();
			const disclosure = element<HTMLDetailsElement>(`${readCard} .tool-preview:not(.hidden)`);
			check(disclosure.open && text(`${readCard} .tool-preview mark.current`) === preview, "Revealing the page did not select and disclose the matching preview");
			check(element(".earlier-btn").checkVisibility() && !element(findEarlierButton).checkVisibility(), "Find consumed unrelated earlier history or left an action for the mounted match");
			for (const [needle, selector] of [[final, `${readCard} .tool-output`], [result, `${sampleCard} .tool-output`], [diagnostic, `${sampleCard} .tool-result-diagnostics`]]) {
				await searchTranscript(needle);
				check(text(".find-status") === "1/1" && text(`${selector} mark.current`) === needle, `Find failed to highlight distinct displayed evidence once: ${needle}`);
			}
			check(!document.querySelector(".tool-events"), "Finding earlier output recreated a raw receipt disclosure");
		} finally {
			element('.find-bar [aria-label="Close find"]').click();
			element<VscodeTextfield>(".find-input").value = "";
		}
	}, false);
	run("Find searches the current output of a detached task parent", async () => {
		const task = { toolCallId: "earlier-find-task", toolName: "task" };
		const child = { id: "FindTaskChild", status: "running", task: "Restore inline progress" };
		const obsolete = "superseded parent progress needle";
		const current = "current detached parent needle";
		init([obsolete, current].map(text => ({ type: "tool_execution_update", ...task, partialResult: { content: [{ type: "text", text }], details: { progress: [child] } } })), { messages: [
			{ role: "user", content: "Earlier task request" },
			{ role: "assistant", content: [{ type: "toolCall", id: task.toolCallId, name: task.toolName, arguments: { tasks: [{ name: child.id, task: child.task }] } }] },
			...Array.from({ length: 162 }, (_, i) => ({ role: "user", content: `Later request ${i}` })),
		] });
		const card = `[data-tool-call-id="${task.toolCallId}"]`;
		try {
			check(document.querySelector(`.subagent[data-agent-id="${child.id}"]`) && !document.querySelector(card), "Task projection fixture did not leave the parent detached");
			await searchTranscript(obsolete);
			check(text(".find-status") === "No matches" && !element(findEarlierButton).checkVisibility(), "Find counted superseded task output");
			await searchTranscript(current);
			check(text(".find-status") === "Matches in earlier messages" && element(findEarlierButton).checkVisibility(), "Find missed the detached task parent's current output");
			check(!document.querySelector(card), "Find mounted the task parent during discovery");
			element<VscodeButton>(findEarlierButton).click();
			await settleFind();
			check(text(`.transcript ${card} .tool-output mark.current`) === current && text(".find-status") === "1/1", "Find did not select the current output on its earlier task parent");
			check(document.querySelectorAll(card).length === 1, "Find duplicated the revealed task parent");
		} finally {
			element('.find-bar [aria-label="Close find"]').click();
			element<VscodeTextfield>(".find-input").value = "";
		}
	}, false);
	run("Working shows only the latest qualifying summary line without replacing its spinner", async () => {
		const update = (content: unknown[]) => event({ type: "message_update", messageId: "live", message: { role: "assistant", content } });
		event({ type: "agent_start" });
		const transcript = element(".transcript");
		const activity = element(activityRow);
		const spinner = element(workingSpinner);
		const assertWorking = (expected: string) => {
			check(workingLabelIs(expected), `Expected one visible Working spinner labelled ${expected}`);
			check(element(workingSpinner) === spinner && transcript.lastElementChild === activity, "The Working spinner was replaced or moved from the transcript tail");
		};
		const blank = { type: "thinking", summary: true, thinking: " " };
		const markupOnly = { ...blank, thinking: "** **" };
		const unmarked = { type: "thinking", thinking: "Unmarked reasoning" };
		const ignoredTail = [blank, markupOnly, unmarked, { ...unmarked, summary: false, thinking: "Raw reasoning" }];
		update(ignoredTail);
		assertWorking("Working...");

		const first = ["Planning. Checking scope…", ...Array.from({ length: 15 }, (_, i) => `Provider evidence ${i + 1}.`)];
		const second = [...Array.from({ length: 15 }, (_, i) => `Checking source ${i + 1}.`), "Checking <files>......"];
		const reasoning = [...second.slice(0, -1), "  **Checking** <files>......  ", " "].join("\r");
		const content = [{ ...blank, thinking: first.join("\n") }, { ...blank, thinking: reasoning, providerNote: "Do not show this metadata" }, ...ignoredTail];
		const expected = "Checking <files>...";
		update(content);
		assertWorking(expected);
		check(!element(workingLabel).childElementCount, "The Working label must be literal text, without markup");
		const glyph = element(".pilot-spinner-frame", spinner);
		check(glyph.checkVisibility() && getComputedStyle(glyph).color === "rgb(191, 154, 255)", "Working must retain its visible purple spinner");
		check(matchMedia("(prefers-reduced-motion: reduce)").matches || glyph.getAnimations({ subtree: true }).some(animation => animation.playState === "running"), "The Working spinner must animate unless reduced motion is enabled");
		const evidence = [...document.querySelectorAll<HTMLElement>(".transcript .thinking:not(.thinking-summary) > .md")].find(body => body.dataset.src === reasoning);
		check(evidence?.parentElement instanceof HTMLDetailsElement && !evidence.parentElement.open && evidence.querySelector("strong")?.textContent === "Checking" && evidence.textContent?.includes("......"), "Live root reasoning must keep its ordinary collapsed disclosure and unmodified Markdown evidence");
		update(content);
		assertWorking(expected);
		update(thinkingMessage("Abandoned preceding line\r\n**Reviewing** the result…").content);
		assertWorking("Reviewing the result...");
		update(ignoredTail);
		assertWorking("Reviewing the result...");

		const tool = { toolCallId: "check-file", toolName: "read", args: { path: "src/example.ts" } };
		event({ type: "message_end", messageId: "live", message: { role: "assistant", content: [...content, { type: "toolCall", id: tool.toolCallId, name: tool.toolName, arguments: tool.args }] } });
		assertWorking(expected);
		const summaries = [...document.querySelectorAll(".transcript > .msg.assistant .thinking-summary")];
		check(summaries.length === 2, "Finalizing the snapshot did not retain both summary blocks");
		for (const [index, lines] of [first, second].entries()) {
			const displayed = [...summaries[index].querySelectorAll(".thinking-summary-headline, .thinking-summary-line")];
			check(displayed.length === lines.length && displayed.every((line, i) => line.textContent === lines[i]), "A finalized summary lost provider lines or punctuation");
		}
		event({ type: "tool_execution_start", ...tool });
		assertWorking(expected);
		event({ type: "tool_execution_end", ...tool, result: { content: [{ type: "text", text: "File contents" }] } });
		event({ type: "agent_end", isTerminal: false });
		assertWorking(expected);
		event({ type: "agent_start" });
		event({ type: "message_start", messageId: "next", message: { role: "assistant", content: [] } });
		assertWorking(expected);
		event({ type: "message_update", messageId: "next", message: thinkingMessage("Planning next step\nVerifying **the result**..") });
		assertWorking("Verifying the result...");
		event({ type: "message_end", messageId: "next", message: { role: "assistant", content: [{ type: "text", text: "Checked the result." }] } });
		assertWorking("Verifying the result...");

		event({ type: "session_settled" });
		check(!document.querySelector(activityRow) && text('.footer [data-activity="ready"]') === "Ready", "Settling did not remove activity and return the footer to Ready");
		const findInput = element<VscodeTextfield>(".find-input");
		const previousQuery = findInput.value;
		try {
			for (const [index, query] of [first[1], second.at(-1)!].entries()) {
				await searchTranscript(query);
				const match = summaries[index].querySelector(".thinking-summary-line mark.current");
				check(text(".find-status") === "1/1" && match?.checkVisibility() && match.textContent === query, `Find did not reveal the retained provider line: ${query}`);
			}
		} finally {
			element('.find-bar [aria-label="Close find"]').click();
			findInput.value = previousQuery;
		}
		event({ type: "message_update", messageId: "late", message: thinkingMessage("Late summary while idle") });
		event({ type: "agent_start" });
		check(text(workingLabel) === "Working...", "The next turn inherited a settled or idle summary");
	});
	for (const stopReason of ["aborted", "error"] as const) {
		run(`Working clears the summary after a confirmed provider ${stopReason}`, () => {
			event({ type: "agent_start" });
			event({ type: "message_update", messageId: "live", message: thinkingMessage("Checking before stop") });
			check(text(workingLabel) === "Checking before stop...", "Missing live summary before provider stop");
			event({ type: "message_end", messageId: "live", message: { ...thinkingMessage("Checking before stop"), stopReason } });
			check(!document.querySelector(activityRow), "The activity row survived a confirmed provider stop");
			check(!document.querySelector(".footer .elapsed"), "Elapsed time survived a confirmed provider stop");
			event({ type: "agent_end", isTerminal: true });
			event({ type: "prompt_result", agentInvoked: true, status: stopReason, sessionSettled: true });
			event({ type: "session_settled" });
			check(!document.querySelector(readyDivider), `A provider ${stopReason} was marked Ready`);
			event({ type: "agent_start" });
			check(text(workingLabel) === "Working...", "The next turn inherited the stopped provider's summary");
		});
	}
	run("Working restores only in-flight summaries and keeps finalized provider text in history", async () => {
		const inFlight = "**Checking** https://example.com/status";
		const headline = "Retained plan…";
		const remainder = ["Continuing the review.", "Confirm the result before requesting another round of provider review!"];
		const signature = "opaque-retained-provider-signature";
		const retained = { role: "assistant", content: [
			{ type: "thinking", summary: true, thinking: " \r\n\t", duration: 0 },
			{ type: "thinking", summary: true, thinking: ["", "Retained **plan**…", " \t", ...remainder].join("\r\n"), signature },
			{ type: "thinking", summary: false, thinking: "Raw reasoning" },
		] };
		const snapshot = { conversationId: `${currentId}-restored`, meta: { ...meta, id: currentId, status: "working" }, messages: [retained], inflight: { messageId: "live", message: thinkingMessage(inFlight) } };
		const replay = [{ type: "agent_start" }, { type: "message_update", messageId: "older", message: thinkingMessage("Replayed") }];
		function retainedSummary(): HTMLDetailsElement {
			const marked = element<HTMLDetailsElement>(".transcript > .msg.assistant .thinking-summary");
			check(marked.closest(".msg.assistant")?.querySelectorAll(".thinking-summary").length === 1, "A blank marked block must not manufacture a summary or its duration tab stop");
			const heading = marked.querySelector(":scope > summary.thinking-summary-heading");
			check(marked instanceof HTMLDetailsElement && heading && heading.checkVisibility() && !marked.open, "Finalized multiline provider reasoning must start with one collapsed disclosure");
			check(heading.textContent === `Thinking · ${headline}` && marked.querySelectorAll("summary").length === 1, "The retained heading must show the exact provider headline with one Thinking prefix");
			const chevron = getComputedStyle(heading, "::before");
			check(chevron.content !== "none" && chevron.insetInlineStart !== "auto" && getComputedStyle(heading, "::after").content === "none" && getComputedStyle(heading).listStyleType === "none", "The disclosure must show a single leading chevron");
			check(!marked.querySelector(".card-icon, .md") && !marked.textContent?.includes(signature) && marked.getAnimations({ subtree: true }).length === 0, "Retained provider text must not show a thought glyph, animation, duplicate Markdown, or signature");
			const lines = [...marked.querySelectorAll(".thinking-summary-line")];
			check(lines.length === remainder.length && lines.every((line, index) => line.textContent === remainder[index] && !line.checkVisibility()), "Only the subsequent nonblank provider lines belong in the closed body, with punctuation and source order intact");
			return marked;
		}

		event({ type: "agent_start" });
		event({ type: "message_end", messageId: "completion-only", message: retained });
		check(workingLabelIs(`${remainder[1]}...`), "A summary received only on message_end did not update Working while still busy");
		retainedSummary();

		init(replay, snapshot);
		check(workingLabelIs("Checking https://example.com/status..."), "Historical updates displaced the formatted current summary");
		check(!element(workingLabel).querySelector("a"), "Restoring a summary turned the activity label into a link");
		const restored = retainedSummary();
		const retainedHeading = restored.querySelector<HTMLElement>(":scope > summary.thinking-summary-heading")!;
		restored.style.maxInlineSize = "18ch";
		retainedHeading.click();
		const lines = [...restored.querySelectorAll(".thinking-summary-line")];
		check(restored.open && lines.length === remainder.length && lines.every((line, index) => line.checkVisibility() && line.textContent === remainder[index]), "One disclosure must reveal every remaining provider line intact");
		const longLine = document.createRange();
		longLine.selectNodeContents(lines[1]);
		check(new Set([...longLine.getClientRects()].map(rect => rect.top)).size > 1, "A retained source line must wrap visually without being split into multiple disclosure entries");
		retainedHeading.click();
		restored.style.removeProperty("max-inline-size");
		const raw = element<HTMLDetailsElement>(".transcript > .msg.assistant details.thinking:not(.thinking-summary)");
		const rawHeading = raw.querySelector<HTMLElement>(":scope > summary");
		const rawBody = raw.querySelector(":scope > .md");
		check(rawHeading?.querySelector(".thinking-label")?.textContent === "Thinking" && rawHeading.checkVisibility() && rawBody && !raw.open && !rawBody.checkVisibility(), "Ordinary thinking must retain its original collapsed disclosure");
		rawHeading.click();
		check(raw.open && rawBody.checkVisibility() && rawBody.textContent?.trim() === "Raw reasoning", "Opening raw thinking did not reveal its reasoning");
		rawHeading.click();
		check(!raw.open && !rawBody.checkVisibility(), "Raw thinking could not be collapsed again");
		const findInput = element<VscodeTextfield>(".find-input");
		const previousQuery = findInput.value;
		try {
			for (const query of ["Thinking ·", "Thinking summary", "Continuing the review...", signature]) {
				await searchTranscript(query);
				check(text(".find-status") === "No matches", `Find included non-provider summary text: ${query}`);
			}
			await searchTranscript(headline);
			const headlineMatch = restored.querySelector(".thinking-summary-headline mark.current");
			check(text(".find-status") === "1/1" && !restored.open && headlineMatch?.checkVisibility() && headlineMatch.textContent === headline, "Find must highlight the exact headline once without expanding it");
			await searchTranscript(remainder[0]);
			const lineMatch = restored.querySelector(".thinking-summary-line mark.current");
			check(text(".find-status") === "1/1" && restored.open && lineMatch?.checkVisibility() && lineMatch.textContent === remainder[0], "Find did not open the disclosure and highlight the exact provider line once");
		} finally {
			element('.find-bar [aria-label="Close find"]').click();
			restored.open = false;
			findInput.value = previousQuery;
		}
		event({ type: "message_update", messageId: "live", message: thinkingMessage("Verifying returned status") });
		check(workingLabelIs("Verifying returned status..."), "The restored URL label prevented subsequent live summary updates");
		check(restored.isConnected && retainedSummary() === restored, "Live activity replaced the visible retained summary");
		init(replay, { ...snapshot, inflight: null });
		check(workingLabelIs("Working..."), "A reconnect without an in-flight message showed a stale or replayed summary");
		event({ type: "message_update", messageId: "live", message: thinkingMessage("Previous conversation") });
		check(workingLabelIs("Previous conversation..."), "Missing live summary before conversation replacement");
		send({ type: "reset", conversationId: `${currentId}-replacement`, messages: snapshot.messages, subagents: [], state: { ...baseState, isStreaming: true }, changes: [], diffGeneration: 0, inlineDiffSources: [], inflight: null, runningTools: [], presentation: { statuses: {}, widgets: {} }, runtimeEvents: replay });
		check(workingLabelIs("Working..."), "The replacement conversation inherited a previous summary");
	});
	function spinnerCase(name: string, body: (fixture: {
		spinner: Spinner;
		glyph: HTMLSpanElement;
		label: HTMLSpanElement;
		visibleFrame: () => HTMLSpanElement;
		seek: (time: number) => void;
		setReducedMotion: (value: boolean) => void;
	}) => void): void {
		run(name, () => {
			const { matchMedia } = window;
			let reduced = false;
			const motion = Object.defineProperty(new EventTarget(), "matches", { get: () => reduced }) as MediaQueryList;
			window.matchMedia = () => motion;
			const spinner = createSpinner({
				frames: [{ text: "⠋", color: "red" }, { text: "⠙", color: "blue" }, { text: "⠸", color: "green" }],
				interval: 135, message: "Working…", messageColor: "green",
			});
			const [glyph, label] = spinner.el.querySelectorAll<HTMLSpanElement>(":scope > span");
			document.body.append(spinner.el);
			try {
				body({ spinner, glyph, label,
					visibleFrame() {
						const viewport = glyph.getBoundingClientRect();
						const frame = [...glyph.querySelectorAll<HTMLSpanElement>("span > span")].find(candidate => {
							const bounds = candidate.getBoundingClientRect();
							return Math.abs(bounds.top - viewport.top) < 1 && Math.abs(bounds.bottom - viewport.bottom) < 1;
						});
						check(frame, "Expected one full frame in the glyph viewport");
						return frame;
					},
					seek(time) {
						const [animation] = glyph.getAnimations({ subtree: true });
						check(animation, "Spinner playback is missing");
						animation.currentTime = time;
					},
					setReducedMotion(value) { reduced = value; motion.dispatchEvent(new Event("change")); },
				});
			} finally {
				spinner.stop();
				spinner.el.remove();
				window.matchMedia = matchMedia;
			}
		});
	}
	spinnerCase("spinner shows one colored glyph per step and loops", ({ spinner, glyph, seek, visibleFrame }) => {
		check(glyph.getAttribute("aria-hidden") === "true", "Frames must not be spoken");
		check(visibleFrame().textContent === "⠋", "An inactive spinner must show the first frame");
		spinner.start();
		for (const [time, text, color] of [[134, "⠋", "red"], [135, "⠙", "blue"], [270, "⠸", "green"], [405, "⠋", "red"]] as const) {
			seek(time);
			const frame = visibleFrame();
			check(frame.textContent === text && frame.style.color === color, `Incorrect glyph or color at ${time} ms`);
		}
	});
	spinnerCase("spinner updates its literal message and color without restarting", ({ spinner, label, seek, visibleFrame }) => {
		check(label.textContent === "Working…" && label.style.color === "green", "Missing configured message or color");
		spinner.start();
		seek(150);
		spinner.setMessage("<b>Still working…</b>", "purple");
		check(String(label.textContent) === "<b>Still working…</b>" && String(label.style.color) === "purple" && !label.childElementCount, "Live message or color was not applied as text");
		check(visibleFrame().textContent === "⠙", "Message update restarted the animation");
		spinner.setMessage("Checking output…");
		check(String(label.textContent) === "Checking output…" && label.style.color === "green", "Message did not return to its configured color");
	});
	spinnerCase("spinner pauses and holds the first frame under reduced motion", ({ spinner, glyph, seek, visibleFrame, setReducedMotion }) => {
		spinner.start();
		seek(150);
		spinner.stop();
		check(visibleFrame().textContent === "⠙" && glyph.getAnimations({ subtree: true })[0]?.playState === "paused", "Stopped spinner did not hold its current frame");
		spinner.start();
		seek(150);
		setReducedMotion(true);
		check(visibleFrame().textContent === "⠋" && !glyph.getAnimations({ subtree: true }).length, "Reduced motion did not hold the first frame");
		setReducedMotion(false);
		seek(150);
		check(visibleFrame().textContent === "⠙", "Spinner did not resume after reduced motion was disabled");
	});
	run("agent_end: nonterminal work remains active, yielded async work is disclosed", () => {
		event({ type: "agent_start" });
		event({ type: "agent_end", isTerminal: false, yielded: false });
		check(document.querySelector(activityRow) && !document.querySelector(readyDivider), "Nonterminal agent end falsely settled work");
		const waitingMeta = { ...meta, id: currentId, status: "working", awaitingAsyncWork: true };
		const waitingPill = '.footer [data-activity="awaiting-background"]';
		function assertAwaiting(): void {
			check(text(`${waitingPill} .pilot-spinner > :last-child`) === "Awaiting background work", "Background wait did not explain the activity phase");
			const spinner = element(`${waitingPill} .pilot-spinner-frame`);
			check(spinner.checkVisibility() && (matchMedia("(prefers-reduced-motion: reduce)").matches || spinner.getAnimations({ subtree: true }).some(animation => animation.playState === "running")), "Background wait did not show an active spinner");
			check(!document.querySelector(`${activityRow}, .footer .elapsed, .footer .ready-state, ${readyDivider}`), "Background wait looked like active execution or a settled session");
			check(element(".composer .stop").checkVisibility(), "A background wait cannot be interrupted");
		}
		event({ type: "agent_end", isTerminal: false, yielded: true, awaitingAsyncWork: true });
		assertAwaiting();
		send({ type: "meta", meta: waitingMeta });
		send({ type: "state", state: { ...baseState, isSettled: false, hasPendingAsyncWork: true } });
		assertAwaiting();
		init([], { meta: waitingMeta });
		assertAwaiting();
		event({ type: "auto_compaction_start" });
		check(workingLabelIs("Compacting...") && !document.querySelector(waitingPill), "Background wait hid active compaction");
		event({ type: "auto_compaction_end" });
		assertAwaiting();
		event({ type: "agent_start" });
		check(workingLabelIs("Working...") && element(".footer .elapsed").checkVisibility() && !document.querySelector(waitingPill), "Resumed work did not restore active execution");
		event({ type: "agent_end", isTerminal: false, yielded: true, awaitingAsyncWork: true });
		event({ type: "session_settled" });
		check(text('.footer [data-activity="ready"]') === "Ready" && !document.querySelector(waitingPill), "Settlement left stale background activity");
		assertReadyDivider();
		check(rows() === 0, "Agent end created duplicate messages");
	});
	run("Ready is a live separator that clears as soon as the composer sends or work starts", async () => {
		init([], { meta: { ...meta, id: currentId, permissionState: { status: "ready" } } });
		check(!document.querySelector(readyDivider), "An initially idle transcript claimed a live turn had finished");
		const started = { type: "agent_start" };
		const reply = { role: "assistant", content: [{ type: "text", text: "Finished reply" }], stopReason: "stop" };
		const ended = { type: "agent_end", isTerminal: true, messages: [reply] };
		const result = { type: "prompt_result", agentInvoked: true, status: "completed", sessionSettled: true };
		const settled = { type: "session_settled" };
		event(started);
		event({ type: "auto_compaction_start", reason: "threshold" });
		event({ type: "auto_compaction_end", result: { summary: "Still waiting for canonical history", tokensBefore: 100 } });
		event({ type: "message_end", messageId: "finished-reply", message: reply });
		event(ended);
		assertReadyDivider();
		event(result);
		event(settled);
		assertReadyDivider();

		draft("Start another turn");
		await updated();
		assertReadyDivider();
		await submitDraft();
		const prompt = posts.find(post => post.type === "prompt");
		check(prompt?.text === "Start another turn", "The real Send action did not submit the draft");
		check(!document.querySelector(readyDivider), "Ready remained after sending while still awaiting host admission");
		includes(".transcript .divider-context", "Context compacted");
		send({ type: "promptResult", requestId: prompt.requestId, accepted: true });
		event(started);
		event(result);
		assertReadyDivider();
		event(started);
		check(!document.querySelector(readyDivider), "A host-started turn did not clear Ready");
		init([started, ended, result, settled], { conversationId: `${currentId}-reopened`, messages: [reply] });
		includes(".transcript .msg.assistant", "Finished reply");
		check(!document.querySelector(readyDivider), "Replay fabricated a transient Ready divider");
	});
	run("invalid root agent_pause: raw child event is inert at the root boundary", () => {
		event({ type: "agent_start" });
		event({ type: "agent_pause", messages: [{ role: "assistant", content: complete }], yielded: true, awaiting: true });
		check(text(workingLabel) === "Working...", "Raw child pause changed root activity");
		check(!text(".footer").includes("Awaiting background work"), "Raw child pause changed root controls");
		check(rows() === 0, "Raw child pause produced root output");
	});
	for (const type of ["turn_start", "turn_end", "advisor_yielded"]) {
		run(`${type}: internal turn activity neither settles work nor duplicates output`, () => {
			event({ type: "agent_start" });
			event({ type, turnIndex: 1, message: { role: "assistant", content: complete }, toolResults: [] });
			check(document.querySelector(activityRow), `${type} falsely settled work`);
			check(rows() === 0, `${type} duplicated message-path output`);
		});
	}
	run("Compacting masks the thinking summary until compaction ends while still busy", () => {
		event({ type: "agent_start" });
		event({ type: "message_update", messageId: "live", message: thinkingMessage("Checking context") });
		check(text(workingLabel) === "Checking context...", "Missing live summary before compaction");
		send({ type: "state", state: { ...baseState, isStreaming: true, isCompacting: true } });
		event({ type: "auto_compaction_start", reason: "threshold", action: "snapcompact" });
		check(text(workingLabel) === "Compacting...", "Thinking took precedence over active compaction");
		check(element(".footer .elapsed").checkVisibility(), "Elapsed time disappeared from the footer during compaction");
		check(!document.querySelector(".transcript .elapsed"), "Compaction moved elapsed time into the transcript");
		send({ type: "state", state: { ...baseState, isStreaming: true, isCompacting: false } });
		event({ type: "auto_compaction_end", aborted: false, willRetry: false });
		check(text(workingLabel) === "Checking context...", "Compaction did not restore the summary while still busy");
	});
	for (const type of ["auto_compaction_start", "manual_compaction_start"]) {
		run(`${type}: the progress card and dashed rule accompany the reported context status`, () => {
			event(type === "manual_compaction_start" ? { type, mode: "handoff" } : { type, reason: "threshold", action: "snapcompact" });
			includes(".footer", type === "manual_compaction_start" ? "Manual compaction" : "Compacting context");
			includes(".footer", type === "manual_compaction_start" ? "handoff" : "threshold");
			if (type === "auto_compaction_start") includes(".footer", "snapcompact");
			check(!document.querySelector(".footer .elapsed"), "Compaction without a start time showed elapsed time");
			const rule = element(".transcript > .compaction-active > .divider-context");
			assertDivider(rule, "Context compaction", "2px", "dashed", contextColor);
			const card = rule.nextElementSibling;
			check(card?.checkVisibility() && card.textContent?.includes("Compacting..."), "The visible compaction progress card must sit below the rule");
		});
	}
	for (const type of ["auto_compaction_end", "manual_compaction_end"]) {
		for (const outcome of ["success", "skipped", "cancelled", "failed"] as const) {
			run(`${type}: ${outcome} has a distinct terminal outcome`, () => {
				event({ type: type.replace("_end", "_start"), reason: "overflow", action: "context-full" });
				event({ type, aborted: outcome === "cancelled", skipped: outcome === "skipped", ...(outcome === "success" ? { result: { summary: "Completion payload only", tokensBefore: 100 } } : {}), ...(outcome === "failed" ? { errorMessage: complete } : {}), willRetry: false });
				if (outcome === "success") check(!text(".footer").includes("Context compacted"), "Success duplicated the transcript divider in the footer");
				else includes(".footer", { skipped: "Compaction skipped", cancelled: "Compaction cancelled", failed: "Compaction failed" }[outcome]);
				check(!/Compacting context…|Manual compaction…/.test(text(".footer")), "Running compaction status survived termination");
				if (outcome === "failed") includes(".notice.warning", complete);
				check(!document.querySelector(".transcript > .compaction-active"), "Finished compaction still shows its progress card");
				check(rows() === (outcome === "success" || outcome === "failed" ? 1 : 0), "Only a successful boundary or failure warning should remain");
				if (outcome === "success") assertDivider(element(".transcript > .compaction-summary > .divider-context"), "Context compacted", "2px", "dashed", contextColor);
				else check(!document.querySelector(".transcript .divider-context"), `${outcome} left a context separator`);
				check(!document.querySelector(".transcript > .compaction-summary > details"), "Compaction outcome fabricated a summary card");
			});
		}
	}
	run("Automatic compaction reports a pending retry without repeating its success in the footer", () => {
		event({ type: "auto_compaction_start", reason: "overflow", action: "context-full" });
		event({ type: "auto_compaction_end", result: { summary: "Retained context", tokensBefore: 100 }, aborted: false, willRetry: true });
		includes(".footer", "Retrying after compaction");
		check(!text(".footer").includes("Context compacted"), "Retry duplicated compaction success in the footer");
		includes(".transcript .divider-context", "Context compacted");
	});
	run("Canonical compaction cards render in transcript order on late refresh and history load without duplication", () => {
		const before = { role: "assistant", timestamp: 1, content: [{ type: "text", text: "Previous reply" }] };
		const record = { role: "compactionSummary", summary: "Retained **project context**.", tokensBefore: 100, timestamp: 2 };
		const records = [record, { ...record, timestamp: 3 }];
		const after = { role: "assistant", timestamp: 4, content: [{ type: "text", text: "Subsequent reply" }] };
		const completion = { type: "auto_compaction_end", result: { summary: record.summary, tokensBefore: record.tokensBefore }, aborted: false, willRetry: false };
		const liveConversation = `${currentId}-live`;
		const refresh = (compactions: typeof records) => send({ type: "reset", conversationId: liveConversation, messages: [before, ...compactions, after], subagents: [], state: baseState, changes: [], diffGeneration: 0, inlineDiffSources: [], inflight: null, runningTools: [], presentation: { statuses: {}, widgets: {} }, runtimeEvents: [completion] });
		function cards(expected: number): HTMLDetailsElement[] {
			const wrappers = [...document.querySelectorAll(".transcript > .compaction-summary")];
			check(wrappers.length === expected && rows() === expected + 2, `Expected two replies and ${expected} canonical cards, got ${rows()} rows including ${wrappers.length} compaction cards`);
			return wrappers.map(wrapper => {
				const rule = wrapper.querySelector<HTMLElement>(":scope > .divider-context");
				const card = wrapper.querySelector<HTMLDetailsElement>(":scope > .divider-context + details.note");
				check(rule && card, "The compaction separator must immediately precede its disclosure");
				assertDivider(rule, "Context compacted", "2px", "dashed", contextColor);
				check(card.querySelector(":scope > summary")?.textContent === "Context compacted", "Missing compaction disclosure label");
				check(card.querySelector(".md p")?.textContent === "Retained project context." && card.querySelector(".md strong")?.textContent === "project context", "Canonical summary Markdown was not rendered");
				return card;
			});
		}

		init([completion]);
		check(!text(".footer").includes("Context compacted"), "Replaying compaction showed a success pill in the footer");
		check(rows() === 0, "Replaying a completion without a canonical record fabricated a card");
		init([], { conversationId: liveConversation });
		event({ type: "message_end", messageId: "before", message: before });
		event({ type: "auto_compaction_start", reason: "threshold" });
		assertDivider(element(".transcript > .compaction-active > .divider-context"), "Context compaction", "2px", "dashed", contextColor);
		event({ type: "message_end", messageId: "after", message: after });
		const [previousReply, subsequentReply] = document.querySelectorAll(".transcript > .msg.assistant");
		const progress = element(".transcript > .compaction-active");
		check(progress === previousReply.nextElementSibling && progress === subsequentReply.previousElementSibling, "New output moved the active compaction to the transcript tail");
		send({ type: "state", state: { ...baseState, isCompacting: false } });
		event(completion);
		const boundary = element(".transcript > .compaction-summary");
		assertDivider(element(".transcript > .compaction-summary > .divider-context"), "Context compacted", "2px", "dashed", contextColor);
		check(boundary === previousReply.nextElementSibling && boundary === subsequentReply.previousElementSibling, "Completion moved the compaction below later output");
		check(rows() === 3 && !boundary.querySelector("details"), "Live completion fabricated a card before the canonical record arrived");

		refresh([record]);
		const [first] = cards(1);
		check(first.parentElement === previousReply.nextElementSibling && first.parentElement === subsequentReply.previousElementSibling, "The late compaction card did not appear between the existing replies");
		check(!first.open, "The new compaction disclosure was not collapsed");
		first.querySelector("summary")!.click();
		check(first.open, "The compaction disclosure could not be expanded");
		refresh([record]);
		check(cards(1)[0] === first && first.open, "Repeating a live refresh replaced the open compaction disclosure");
		refresh(records);
		const [firstAfterRefresh, second] = cards(2);
		check(firstAfterRefresh === first && first.open, "A distinct compaction with identical summary text displaced the first one");
		check(second.parentElement === first.parentElement?.nextElementSibling && second.parentElement === subsequentReply.previousElementSibling, "The later compaction appeared outside its transcript position");

		init([completion], { conversationId: `${currentId}-history`, messages: [before, ...records, after] });
		const [historicalFirst, historicalSecond] = cards(2);
		check(!first.isConnected && !historicalFirst.open && !historicalSecond.open, "History did not load two fresh, collapsed canonical disclosures");
		check(historicalFirst.parentElement?.previousElementSibling?.textContent?.includes("Previous reply") && historicalSecond.parentElement?.nextElementSibling?.textContent?.includes("Subsequent reply"), "History did not place the compactions between the two replies");

		event({ type: "auto_compaction_start", reason: "threshold" });
		event(completion);
		check(document.querySelectorAll(".transcript .divider-context").length === 3, "A live compaction did not add a provisional separator beside the canonical ones");
		event({ type: "agent_start" });
		check(document.querySelectorAll(".transcript .divider-context").length === 3, "Starting the next turn removed the provisional compaction boundary");
		const retainedCards = document.querySelectorAll(".transcript > .compaction-summary > details");
		check(retainedCards[0] === historicalFirst && retainedCards[1] === historicalSecond, "Starting the next turn removed or replaced canonical compaction rows");
	});
	run("Markdown thematic breaks are labelled neutral section separators", () => {
		event({ type: "message_end", messageId: "sections", message: { role: "assistant", content: [{ type: "text", text: "First section\n\n---\n\nSecond section" }] } });
		const rule = element(".transcript .msg.assistant .md .divider-section");
		assertDivider(rule, "Section break", "1px", "solid", "var(--vscode-panel-border)");
		check(rule.previousElementSibling?.textContent === "First section" && rule.nextElementSibling?.textContent === "Second section", "The section separator did not stay between the Markdown paragraphs");
		check(!document.querySelector(`.transcript .divider-context, ${readyDivider}`), "An authored section break was mistaken for a lifecycle divider");
	});
	run("auto_retry_start: attempt delay and full diagnostics reach updating status", () => {
		event({ type: "auto_retry_start", attempt: 2, maxAttempts: 4, delayMs: 1500, errorMessage: complete, errorId: 9 });
		includes(".footer", "Retrying (2/4) in 1.5s");
		includes(".notice.warning", complete);
	});
	for (const success of [true, false]) {
		run(`auto_retry_end: ${success ? "success" : "exhaustion"} clears active retry and preserves errors`, () => {
			event({ type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 1000, errorMessage: "first error" });
			event({ type: "auto_retry_end", success, attempt: 2, finalError: complete, retryErrors: [{ message: "earlier diagnostic", errorId: 9 }] });
			check(!text(".footer").includes("Retrying"), "Active retry survived terminal result");
			if (!success) { includes(".notice.error", complete); includes(".notice.error", "earlier diagnostic"); }
			else check(!document.querySelector(".notice.error"), "Successful retry reported exhaustion");
		});
	}
	const retryDiagnostic = "Provider returned 429: model rate limit exceeded";
	const retryStatus = "Retrying (2/4) in 1.5s";
	const retryStart = { type: "auto_retry_start", attempt: 2, maxAttempts: 4, delayMs: 1500, errorMessage: retryDiagnostic, errorId: 9 };
	const retryFor = (messageId: string) => ({ ...retryStart, pilotRetryMessageId: `host-namespace:${messageId}` });
	const assistantFailure = { role: "assistant", stopReason: "error", errorMessage: retryDiagnostic, errorId: 9, content: [] };
	const transcriptErrors = ".transcript :is(.msg-error, .notice.error)";
	run("a matching live retry replaces an empty assistant failure with one warning", () => {
		event({ type: "message_end", messageId: "host-namespace:failed-empty", message: assistantFailure });
		event(retryFor("failed-empty"));
		includes(".footer", retryStatus);
		includes(".transcript .msg.assistant .notice.warning", `${retryStatus}: ${retryDiagnostic}`);
		check(text(".transcript").split(retryDiagnostic).length === 2, "The empty assistant failure repeated its diagnostic");
		check(!document.querySelector(transcriptErrors), "The retry also left a red error behind");
		check(!document.querySelector(".transcript .retained-partial-label"), "An empty failure claimed that partial output existed");
	});
	run("a successful live retry preserves the prior partial response without reporting an error", () => {
		const partialText = "The assistant started explaining the result.";
		const partial = { role: "assistant", content: [{ type: "text", text: partialText }] };
		event({ type: "message_update", messageId: "host-namespace:failed-partial", message: partial });
		event({ type: "message_end", messageId: "host-namespace:failed-partial", message: { ...assistantFailure, content: partial.content } });
		event(retryFor("failed-partial"));
		const warning = element(".transcript .msg.assistant .notice.warning");
		check(warning.closest(".msg.assistant")?.textContent?.includes(partialText), "The retry warning lost its associated partial response");
		event({ type: "message_end", messageId: "successful-retry", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "The retried request completed." }] } });
		event({ type: "auto_retry_end", success: true, attempt: 2 });
		includes(".transcript", partialText);
		includes(".transcript", "The retried request completed.");
		check(text(".transcript").split(retryDiagnostic).length === 2, "The successful retry removed or repeated the diagnostic");
		check(!document.querySelector(transcriptErrors), "The successful retry reported an error");
		check(!text(".footer").includes("Retrying"), "The successful retry left its active footer status behind");
	});
	run("an untagged retry does not replace an unrelated red assistant failure with the same error class", () => {
		const unrelated = "Provider returned a different rate limit diagnostic";
		event({ type: "message_end", messageId: "unrelated-failure", message: { ...assistantFailure, errorMessage: unrelated } });
		event(retryStart);
		includes(".transcript .msg.assistant .msg-error", unrelated);
		includes(".transcript > .notice.warning", `${retryStatus}: ${retryDiagnostic}`);
		check(text(".transcript").split(unrelated).length === 2, "The unrelated assistant error was repeated");
	});
	run("retry exhaustion stays red and a standalone terminal assistant error is still shown", () => {
		event({ type: "message_end", messageId: "host-namespace:failed-before-exhaustion", message: assistantFailure });
		event(retryFor("failed-before-exhaustion"));
		event({ type: "auto_retry_end", success: false, attempt: 4, finalError: "Provider did not recover" });
		includes(".transcript .msg.assistant .notice.warning", `${retryStatus}: ${retryDiagnostic}`);
		includes(".transcript .notice.error", "Retries exhausted: Provider did not recover");
		check(!text(".footer").includes("Retrying"), "Retry exhaustion left an active footer status");
		event({ type: "agent_start" });
		event({ type: "message_end", messageId: "standalone-terminal-failure", message: { ...assistantFailure, errorMessage: "Terminal provider failure" } });
		includes(".transcript .msg.assistant .msg-error", "Terminal provider failure");
	});
	run("normalized retry replay and paged reset warn only on the owned assistant message and are findable", async () => {
		const retained = { ...assistantFailure, messageId: "host-namespace:assistant-attempt", timestamp: 1, pilotRetryStatus: retryStatus, content: [{ type: "text", text: "Retained partial response" }] };
		const terminal = { ...assistantFailure, messageId: "host-namespace:terminal-attempt", timestamp: 2, content: [{ type: "text", text: "Another failed response" }] };
		const messages = [retained, terminal];
		const runtimeEvents = [{ ...retryStart, pilotRetryMessageId: retained.messageId }];
		function assertReplay(): void {
			const warnings = document.querySelectorAll(".transcript .notice.warning");
			check(warnings.length === 1 && warnings[0]?.textContent?.includes(`${retryStatus}: ${retryDiagnostic}`), "Replay did not produce exactly one full retry warning");
			check(warnings[0]?.closest(".msg.assistant")?.textContent?.includes("Retained partial response"), "Replay attached the warning to the wrong response");
			const errors = document.querySelectorAll(transcriptErrors);
			check(errors.length === 1 && errors[0]?.textContent?.includes(retryDiagnostic) && errors[0]?.closest(".msg.assistant")?.textContent?.includes("Another failed response"), "Replay suppressed the unrelated error with an identical diagnostic");
		}
		init(runtimeEvents, { messages });
		assertReplay();
		const transcriptPage = { generation: 1, watermark: 0, before: null, after: null, anchor: null, offset: 0, rootCount: messages.length, messages, subagents: [], runtimeEvents };
		send({ type: "reset", conversationId: currentId, state: baseState, messages: [], inflight: null, runningTools: [], changes: [], diffGeneration: 0, inlineDiffSources: [], presentation: { statuses: {}, widgets: {} }, subagents: [], transcriptPage });
		assertReplay();
		await searchTranscript(retryStatus);
		check(text(".find-status") === "1/1" && text(".transcript mark.current") === retryStatus, "Find did not locate the retry status on its projected assistant message");
		element('.find-bar [aria-label="Close find"]').click();
	});
	run("retry_fallback_applied: model role and full reason survive display and reconnect", () => {
		const frame = { type: "retry_fallback_applied", from: "model-a", to: "model-b", role: "advisor", reason: complete };
		event(frame);
		includes(".footer", "Fallback advisor: model-b");
		includes(".notice.warning", "model-a → model-b");
		includes(".notice.warning", complete);
		init([frame]);
		check(document.querySelectorAll(".notice.warning").length === 1, "Reconnect duplicated model-switch history");
	});
	run("retry_fallback_succeeded: fallback status clears without an extra row", () => {
		event({ type: "retry_fallback_applied", from: "a", to: "b", role: "main" });
		const before = rows();
		event({ type: "retry_fallback_succeeded", model: "b", role: "main" });
		check(!text(".footer").includes("Fallback"), "Successful fallback remained active");
		check(rows() === before, "Fallback success added redundant history");
	});
	run("cache_warming_start: background cache work stays out of transcript", () => {
		event({ type: "cache_warming_start", phase: "idle", provider: "test", model: "original" });
		includes(".footer", "Warming cache");
		check(rows() === 0, "Cache warming produced transcript noise");
	});
	for (const outcome of ["hit", "miss", "aborted", "error"]) {
		run(`cache_warming_end: ${outcome} clears background status${outcome === "error" ? " and preserves diagnostics" : " quietly"}`, () => {
			event({ type: "cache_warming_start", phase: "idle", provider: "test", model: "original" });
			event({ type: "cache_warming_end", phase: "idle", provider: "test", model: "original", outcome, ...(outcome === "error" ? { warmingStopReason: complete } : {}) });
			check(!text(".footer").includes("Warming cache"), "Cache status did not clear");
			if (outcome === "error") includes(".notice.warning", complete);
			else check(rows() === 0, "Benign cache outcome created a transcript row");
		});
	}
	for (const type of ["model_changed", "config_update"]) {
		run(`${type}: refreshed state updates actual model and thinking controls`, () => {
			event({ type, model: { provider: "new", id: "new-model", name: "New model" }, thinkingLevel: "high" });
			send({ type: "state", state: { ...baseState, model: { provider: "new", id: "new-model", name: "New model" }, thinkingLevel: "high" } });
			includes(".footer .model-btn", "New model");
			includes(".thinking-btn", "high");
			check(rows() === 0, "Configuration refresh duplicated transcript output");
		});
	}
	run("current model and override text remain readable on VS Code theme surfaces", async () => {
		const rootStyle = document.documentElement.style.cssText;
		const bodyClass = document.body.className;
		try {
			for (const theme of vscodeThemes) {
				applyTheme(document, theme);
				send({ type: "chatConfig", toolCardsCollapsed: true, sendWhileBusy: "steer", settingDefaults: { model: { provider: "test", id: "original" }, thinkingLevel: "high", permissionMode: "edits" } });
				init([], { state: { ...baseState, thinkingLevel: "low" }, meta: { ...meta, id: currentId, permissionMode: "ask", permissionState: { status: "ready", revision: 1 } } });
				await updated();
				for (const selector of [".model-setting", ".thinking-setting", ".mode-setting"]) {
					const setting = element(selector);
					check(setting.dataset.overridden === String(selector !== ".model-setting"), `${theme.name}: wrong override state for ${selector}`);
					const button = setting.querySelector<HTMLElement>(".model-btn");
					const value = setting.querySelector<HTMLElement>(".setting-value");
					check(value && contrast(value) >= 4.5, `${theme.name}: ${selector} value text is below 4.5:1 on its actual rendered surface (${value ? contrast(value).toFixed(2) : "missing"}:1)`);
					if (setting.dataset.overridden === "true") {
						check(!getComputedStyle(setting.querySelector(".setting-content")!, "::after").content.includes("Override"), `${theme.name}: override added a second badge`);
						check(button?.getAttribute("aria-description")?.includes("Override"), `${theme.name}: override is missing its accessible description`);
					}
				}
				check(getComputedStyle(element(".thinking-setting .setting-value")).color !== getComputedStyle(element(".model-setting .setting-value")).color, `${theme.name}: overridden value is indistinguishable from the default`);
				send({ type: "models", models: [baseState.model], levels: ["low", "high"], starred: [] });
				element<VscodeButton>(".model-setting .model-btn").click();
				await updated();
				const selected = element<HTMLElement>(".picker .pick.current");
				const selectedLabel = element<HTMLElement>(".model-summary", selected);
				const selectedChoice = element<HTMLElement>(".model-choice", selected);
				const selectedSurface = selected.shadowRoot?.querySelector<HTMLElement>(".base");
				check(selectedSurface, `${theme.name}: could not observe the selected button surface`);
				check(selected.getAttribute("aria-checked") === "true" && getComputedStyle(selectedLabel, "::after").content.includes("Current"), `${theme.name}: current model lacks a visible marker or its checked state`);
				check(contrast(selectedChoice, selectedSurface) >= 4.5, `${theme.name}: current model text is below 4.5:1 on its actual selected button surface`);
				document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
				const trigger = element<VscodeButton>(".send-options");
				const chooser = element(".busy-send-chooser");
				for (const mode of ["busy", "idle"] as const) {
					if (mode === "busy") busy();
					else init([], { meta: { ...meta, id: currentId, permissionMode: "ask", permissionState: { status: "ready", revision: 1 } } });
					draft("Unsent draft");
					await trigger.updateComplete;
					trigger.click();
					const fieldset = element(`fieldset.${mode === "busy" ? "busy" : "draft"}-send-options`, chooser);
					const choice = element<HTMLInputElement>('input:not(:checked)', fieldset);
					choice.focus();
					choice.click();
					await updated();
					const checked = element<HTMLInputElement>('input:checked', fieldset);
					const unchecked = element<HTMLInputElement>('input:not(:checked)', fieldset);
					const label = element<HTMLElement>('div:has(input:checked) > label', fieldset);
					const hint = element<HTMLElement>('div:has(input:checked) > p', fieldset);
					check(checked === choice && document.activeElement === checked && getComputedStyle(label).fontWeight === "600", `${theme.name} (${mode}): checked delivery lacks its native selection or bold label`);
					check(contrast(label) >= 4.5 && contrast(hint) >= 4.5, `${theme.name} (${mode}): selected delivery text or its explanation is below 4.5:1 on the actual widget surface`);
					for (const radio of [checked, unchecked]) {
						const ring = getComputedStyle(radio);
						check(ring.borderTopStyle !== "none" && parseFloat(ring.borderTopWidth) > 0 && contrastRatio(ring.borderTopColor, effectiveBackground(radio)) >= 3,
							`${theme.name}: the ${radio.id} ring is not visible at 3:1 contrast`);
					}
					const dot = (radio: HTMLInputElement): CSSStyleDeclaration | undefined => {
						const style = getComputedStyle(radio, "::before");
						if (style.content !== "none" && style.content !== "normal" && style.display !== "none" && style.visibility === "visible" &&
							Number(style.opacity) > 0 && parseFloat(style.width) > 0 && parseFloat(style.height) > 0) return style;
						return undefined;
					};
					const checkedDot = dot(checked);
					const uncheckedDot = dot(unchecked);
					check(checkedDot && contrastRatio(checkedDot.backgroundColor, effectiveBackground(checked)) >= 3 &&
						(!uncheckedDot || contrastRatio(uncheckedDot.backgroundColor, effectiveBackground(unchecked)) === 1),
						`${theme.name}: ${checked.id} has no contrasting dot to distinguish it from ${unchecked.id}`);
					const [red, green, blue] = rgb(checkedDot.backgroundColor);
					check(red > green && green > blue, `${theme.name}: ${checked.id} did not use a warm orange selection dot`);
					document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
					check(!chooser.checkVisibility() && trigger.getAttribute("aria-expanded") === "false", `${theme.name} (${mode}): Escape did not dismiss the delivery chooser`);
					noSubmission();
				}
				init([], { meta: { ...meta, id: currentId, permissionMode: "ask", permissionState: { status: "ready", revision: 1 } } });
				const checkStatus = (selector: string, expected: string): HTMLElement => {
					const label = element<HTMLElement>(selector);
					check(label.checkVisibility() && label.textContent?.includes(expected), `${theme.name}: expected visible status ${expected}`);
					const ratio = contrast(label);
					check(ratio >= 4.5, `${theme.name}: ${expected} is below 4.5:1 on its actual rendered surface (${ratio.toFixed(2)}:1)`);
					return label;
				};
				const ready = checkStatus('.footer [data-activity="ready"]', "Ready");
				check(parseFloat(getComputedStyle(ready).borderInlineStartWidth) >= 2, `${theme.name}: Ready has no independent status accent`);
				send({ type: "connection", connected: false });
				checkStatus('.footer [data-activity="disconnected"]', "Connection lost · activity unknown");
				const reconnect = checkStatus(".banner .pilot-spinner > :last-child", "Connection lost");
				check(parseFloat(getComputedStyle(element(".banner")).borderInlineStartWidth) >= 2 && reconnect.textContent?.includes("unknown"), `${theme.name}: reconnect status lacks a leading accent or the unknown-activity qualifier`);
				send({ type: "connection", connected: true });
				init([], { meta: { ...meta, id: currentId, permissionState: { status: "error", revision: 2, error: "Policy not acknowledged" } } });
				checkStatus('.footer [data-activity="blocked"]', "Policy blocked");
				const policy = checkStatus(".banner [role=status]", "Policy not acknowledged");
				check(parseFloat(getComputedStyle(element(".banner")).borderInlineStartWidth) >= 2 && policy.textContent?.includes("blocked"), `${theme.name}: policy banner has no leading accent or blocked-work explanation`);
				busy();
				event({ type: "agent_start" });
				element<VscodeButton>(".stop").click();
				checkStatus('.footer [data-activity="interrupt-requested"] .pilot-spinner > :last-child', "Interruption requested");
				check(text(".delivery-status").includes("awaiting reported outcome"), `${theme.name}: interruption lost its pending-outcome label`);
				event({ type: "agent_end", isTerminal: true });
			}
		} finally {
			document.documentElement.style.cssText = rootStyle;
			document.body.className = bodyClass;
		}
	});
	run("empty onboarding keeps its top visible and Follow ready until real output arrives", () => shortChat(async (doc, sendToChat) => {
		const transcript = element(".transcript", doc);
		const follow = element<HTMLButtonElement>('button[aria-label="Follow output"]', doc);
		const banner = element(".empty-banner-art", doc);
		const bannerImage = element<HTMLImageElement>("img.empty-banner", banner);
		const firstStarter = element<VscodeButton>(".starter", doc);
		const starterTitle = element(".starter-title", firstStarter);
		await Promise.all([bannerImage.decode(), firstStarter.updateComplete, doc.fonts.ready]);
		const hint = element(".empty-hints", doc);
		check(follow.getAttribute("aria-pressed") === "true" && transcript.scrollTop === 0, "An empty conversation started paused or scrolled away from its top");
		function assertWelcomeVisible(action: string): void {
			const transcriptBounds = transcript.getBoundingClientRect();
			const bannerBounds = bannerImage.getBoundingClientRect();
			const titleBounds = starterTitle.getBoundingClientRect();
			const fullyVisible = (node: HTMLElement, bounds: DOMRect) => node.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
				bounds.width > 0 && bounds.height > 0 &&
				bounds.left >= Math.max(0, transcriptBounds.left) && bounds.top >= Math.max(0, transcriptBounds.top) &&
				bounds.right <= Math.min(doc.documentElement.clientWidth, transcriptBounds.right) && bounds.bottom <= Math.min(doc.documentElement.clientHeight, transcriptBounds.bottom);
			const bannerShown = fullyVisible(bannerImage, bannerBounds);
			const titleShown = fullyVisible(starterTitle, titleBounds);
			check(bannerShown && titleShown, `${action} did not fully show the banner and first starter title ` +
				`(banner shown=${bannerShown} bounds=${JSON.stringify(bannerBounds)}; first title shown=${titleShown} bounds=${JSON.stringify(titleBounds)}; ` +
				`transcript=${JSON.stringify(transcriptBounds)}; viewport=${doc.documentElement.clientWidth}×${doc.documentElement.clientHeight}; font=${getComputedStyle(transcript).fontSize})`);
		}
		assertWelcomeVisible("Opening a short conversation");
		check(hint.textContent?.includes("Close the editor and reconnect later. Work continues on an awake workspace host: your computer locally, the server over SSH."),
			"The empty-chat hint did not distinguish reconnecting after closing the editor from a sleeping local host");
		check(transcript.scrollHeight > transcript.clientHeight, "The short welcome view did not produce a real scroll range");
		const initialTop = transcript.scrollTop;
		transcript.focus();
		await scrollWithKey(transcript, "welcome-end");
		check(transcript.scrollTop > initialTop && follow.getAttribute("aria-pressed") === "true", "Native End did not reveal the empty welcome hints without clearing Follow");
		await scrollWithKey(transcript, "welcome-home");
		check(transcript.scrollTop === 0 && banner.checkVisibility() && firstStarter.checkVisibility(), "Native Home did not return to the welcome banner and first starter");
		assertWelcomeVisible("Native Home");
		const chatWindow = doc.defaultView!;
		const frame = chatWindow.frameElement as HTMLIFrameElement | null;
		check(frame, "The short welcome view lost its real iframe viewport");
		const previousHeight = chatWindow.innerHeight;
		frame.height = "260";
		const requestFrame = Reflect.get(chatWindow, "testNativeRequestAnimationFrame") as typeof requestAnimationFrame;
		const { promise: painted, resolve: paint } = Promise.withResolvers<void>();
		requestFrame(() => requestFrame(() => paint()));
		await painted;
		flush(Reflect.get(chatWindow, "testFrames") as typeof frames);
		check(chatWindow.innerHeight < previousHeight && chatWindow.innerHeight === frame.clientHeight && transcript.clientHeight > 0 && transcript.scrollTop === 0 && follow.getAttribute("aria-pressed") === "true",
			"Resizing short onboarding snapped the empty conversation away from its initial view or changed Follow");
		sendToChat({ type: "event", ev: { type: "message_end", messageId: "first-real-row", message: { role: "assistant", content: [{ type: "text", text: "First real response row." }] } } });
		check(doc.querySelector(".empty-banner-art")?.checkVisibility() === false && !element(".starters", doc).checkVisibility(), "First real output retained the empty-chat onboarding");
		check(follow.getAttribute("aria-pressed") === "true" && transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop <= 1,
			"Follow did not remain enabled and track the first real row after onboarding");
	}, 340));
	run("unknown defaults never use the initial configured state as a reset target", async () => {
		send({ type: "chatConfig", toolCardsCollapsed: true, sendWhileBusy: "steer", settingDefaults: {} });
		const model = { provider: "test", id: "unknown-default" };
		init([], { state: { model, thinkingLevel: "low" } });
		check(element(".thinking-btn").title.includes("Default: unknown"), "Initial selected effort invented a default");
		send({ type: "state", state: { model, thinkingLevel: "high" } });
		init([], { state: { model, thinkingLevel: "high" } });
		check(element(".thinking-setting").dataset.overridden === "false", "Unknown baseline invented an override");
		element<VscodeButton>(".thinking-btn").click();
		await updated();
		check(!document.querySelector('.thinking-menu [data-level="default"]'), "Unknown default exposed a bogus reset");
		check(!text(".thinking-menu").includes("unknown"), "Unknown leaked into thinking choices");
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
	}, false);
	run("thinking_level_changed: configured effective and resolved thinking remain distinct", () => {
		event({ type: "thinking_level_changed", thinkingLevel: "high", configured: "auto", resolved: "medium" });
		includes(".thinking-btn", "auto");
		const control = element(".thinking-btn");
		check(`${control.title} ${control.getAttribute("aria-label")}`.includes("high"), "Effective thinking level is not accessible");
		check(`${control.title} ${control.getAttribute("aria-label")}`.includes("medium"), "Resolved thinking level is not accessible");
		check(rows() === 0, "Thinking configuration created a transcript row");
	});
	run("thinking options use only the live model supplied levels and always retain off and auto", async () => {
		send({ type: "chatConfig", toolCardsCollapsed: true, sendWhileBusy: "steer", settingDefaults: {} });
		const first = { ...baseState.model, reasoning: true };
		send({ type: "state", state: { model: first, thinkingLevel: "auto", effectiveThinkingLevel: "high" } });
		send({ type: "models", models: [first], model: first, levels: ["high", "high"], starred: [] });
		element<VscodeButton>(".thinking-btn").click();
		await updated();
		const options = (): string[] => [...document.querySelectorAll<HTMLElement>('.thinking-menu [role="menuitemradio"]')].map(button => button.dataset.level!);
		check(JSON.stringify(options()) === JSON.stringify(["off", "auto", "high"]), "Selector inferred or duplicated levels outside the supplied options");
		const second = { provider: "new", id: "no-efforts", reasoning: true };
		send({ type: "state", state: { model: second, thinkingLevel: "auto" } });
		await updated();
		check(JSON.stringify(options()) === JSON.stringify(["off", "auto"]), "New model retained old model's thinking levels");
		send({ type: "models", models: [second], model: first, levels: ["max"], starred: [] });
		await updated();
		check(JSON.stringify(options()) === JSON.stringify(["off", "auto"]), "Stale model response restored unsupported levels");
		send({ type: "models", models: [second], model: second, levels: [], starred: [] });
		await updated();
		check(JSON.stringify(options()) === JSON.stringify(["off", "auto"]), "Empty supported levels must offer only off and auto");
		check(!document.querySelector(".thinking-menu .dim:last-child")?.textContent?.includes("Loading"), "Empty levels were misrepresented as loading");
		check(element(".thinking-btn .setting-value").textContent === "auto", "Missing model default must display plain auto");
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
	});
	for (const model of [{ ...baseState.model, reasoning: true, thinkingDefaultLevel: "max" }, { ...baseState.model, reasoning: false }, { provider: "test", id: "no-default", reasoning: true }]) {
		run(`native auto stays plain for model ${model.id}`, async () => {
			send({ type: "state", state: { model, thinkingLevel: "auto", effectiveThinkingLevel: "high", resolvedThinkingLevel: "low" } });
			check(element(".thinking-btn .setting-value").textContent === "auto", "Footer auto included model effort");
			element<VscodeButton>(".thinking-btn").click();
			await updated();
			check(element('.thinking-menu [data-level="auto"]').textContent === "auto", "Menu auto included model effort");
			check(element(".thinking-setting").dataset.overridden === "false", "Auto must stay neutral");
			check(element(".thinking-btn").title.includes("Effective: high") && element(".thinking-btn").title.includes("Resolved: low"), "Tooltip lost supplied effort");
			document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		});
	}
	run("Default applies configured medium while Auto enables native auto", async () => {
		const model = { provider: "plexus", id: "openai-codex/gpt-6.1-sol", reasoning: true };
		send({ type: "chatConfig", toolCardsCollapsed: true, sendWhileBusy: "steer", settingDefaults: { thinkingLevel: "medium" } });
		init([], { state: { model, thinkingLevel: "high", effectiveThinkingLevel: "high" } });
		send({ type: "models", models: [model], model, levels: ["low", "medium", "high", "unknown"], starred: [] });
		element<VscodeButton>(".thinking-btn").click();
		await updated();
		const reset = element<VscodeButton>('.thinking-menu [data-level="default"]');
		check(reset.textContent === "default (medium)" && reset.getAttribute("role") === "menuitem" && !reset.hasAttribute("aria-checked"), "Default is not a distinct non-radio action");
		check(!document.querySelector('.thinking-menu [data-level="unknown"]'), "Unrecognized effort became selectable");
		reset.click();
		check(posts.at(-1)?.type === "setThinking" && posts.at(-1)?.level === "medium", "Default did not apply actual medium");
		check(element(".thinking-btn .setting-value").textContent === "high", "Default selection speculatively changed reported state");
		send({ type: "error", message: "Default rejected" });
		check(element(".thinking-btn .setting-value").textContent === "high", "Failed reset changed reported state");
		event({ type: "thinking_level_changed", configured: "medium", thinkingLevel: "medium" });
		check(element(".thinking-btn .setting-value").textContent === "medium" && element(".thinking-setting").dataset.overridden === "false", "Acknowledged default medium is not neutral");
		element<VscodeButton>(".thinking-btn").click();
		await updated();
		check(document.querySelectorAll('.thinking-menu [aria-checked="true"]').length === 1 && element('.thinking-menu [data-level="medium"]').getAttribute("aria-checked") === "true", "Default plus explicit medium caused double selection");
		element<VscodeButton>('.thinking-menu [data-level="auto"]').click();
		check(posts.at(-1)?.type === "setThinking" && posts.at(-1)?.level === "auto", "Native Auto did not send auto");
		check(element(".thinking-btn .setting-value").textContent === "medium", "Auto selection speculatively changed reported state");
		event({ type: "thinking_level_changed", configured: "auto", thinkingLevel: "high", resolved: "low" });
		check(element(".thinking-btn .setting-value").textContent === "auto" && element(".thinking-setting").dataset.overridden === "false", "Native auto is not plain and neutral");
		element<VscodeButton>(".thinking-btn").click();
		await updated();
		check(document.querySelectorAll('.thinking-menu [aria-checked="true"]').length === 1 && element('.thinking-menu [data-level="auto"]').getAttribute("aria-checked") === "true", "Auto did not become the sole selected native level");
		send({ type: "chatConfig", toolCardsCollapsed: true, sendWhileBusy: "steer", settingDefaults: { thinkingLevel: "auto" } });
		await updated();
		check(element('.thinking-menu [data-level="default"]').getAttribute("role") === "menuitem" && !element('.thinking-menu [data-level="default"]').hasAttribute("aria-checked"), "Configured auto did not retain separate action semantics");
		element<VscodeButton>('.thinking-menu [data-level="default"]').click();
		check(posts.at(-1)?.level === "auto", "Default auto did not apply native auto");
		send({ type: "chatConfig", toolCardsCollapsed: true, sendWhileBusy: "steer", settingDefaults: {} });
		element<VscodeButton>(".thinking-btn").click();
		await updated();
		check(!document.querySelector('.thinking-menu [data-level="default"]'), "Missing configured default inferred received effort");
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
	});
	run("catalogue default is stable across effort events and unavailable defaults cannot dispatch", async () => {
		send({ type: "chatConfig", toolCardsCollapsed: true, sendWhileBusy: "steer", settingDefaults: { thinkingLevel: "high" } });
		const first = { ...baseState.model, reasoning: true, thinkingDefaultLevel: "medium" };
		init([], { state: { model: first, thinkingLevel: "auto", effectiveThinkingLevel: "high" } });
		send({ type: "models", models: [first], model: first, levels: ["low", "high"], starred: [] });
		element<VscodeButton>(".thinking-btn").click();
		await updated();
		const unavailable = element<VscodeButton>('.thinking-menu [data-level="default"]');
		check(unavailable.textContent === "default (medium)" && unavailable.disabled, "Unsupported catalogue default is enabled");
		const before = posts.filter(post => post.type === "setThinking").length;
		unavailable.click();
		check(posts.filter(post => post.type === "setThinking").length === before, "Unsupported Default sent an RPC action");
		event({ type: "thinking_level_changed", configured: "high", thinkingLevel: "high", resolved: "low" });
		await updated();
		check(element('.thinking-menu [data-level="default"]').getAttribute("role") === "menuitem", "Effort event changed catalogue default action role");
		const second = { ...first, id: "second", thinkingDefaultLevel: "max" };
		send({ type: "state", state: { model: second, thinkingLevel: "auto", effectiveThinkingLevel: "low" } });
		await updated();
		check(element('.thinking-menu [data-level="default"]').getAttribute("role") === "menuitem" && element<VscodeButton>('.thinking-menu [data-level="default"]').disabled, "Model change retained stale default or availability");
		send({ type: "models", models: [second], model: first, levels: ["max"], starred: [] });
		await updated();
		check(element<VscodeButton>('.thinking-menu [data-level="default"]').disabled, "Stale model response enabled unsupported reset");
		send({ type: "models", models: [second], model: second, levels: ["max"], starred: [] });
		await updated();
		check(!element<VscodeButton>('.thinking-menu [data-level="default"]').disabled, "Current model options did not enable supported reset");
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
	});
	run("default role medium stays stable and does not follow another selected model", async () => {
		const model = { provider: "plexus", id: "openai-codex/gpt-6.1-sol", reasoning: true, thinkingDefaultLevel: "low" };
		const defaults = { model: { provider: model.provider, id: model.id }, modelThinkingLevel: "medium", thinkingLevel: "off" };
		send({ type: "chatConfig", toolCardsCollapsed: true, sendWhileBusy: "steer", settingDefaults: defaults });
		init([], { state: { model, thinkingLevel: "auto", effectiveThinkingLevel: "xhigh" } });
		check(element(".thinking-btn").title.includes("Default: medium"), "Default role suffix lost to catalogue or task/slow effort");
		send({ type: "models", models: [model], model, levels: ["medium", "high", "xhigh"], starred: [] });
		element<VscodeButton>(".thinking-btn").click();
		await updated();
		element<VscodeButton>('.thinking-menu [data-level="high"]').click();
		event({ type: "thinking_level_changed", configured: "high", thinkingLevel: "high", resolved: "xhigh" });
		check(element(".thinking-setting").dataset.overridden === "true", "High did not differ from configured medium");
		element<VscodeButton>(".thinking-btn").click();
		await updated();
		check(element('.thinking-menu [data-level="default"]').getAttribute("role") === "menuitem", "Selected high changed default role action");
		element<VscodeButton>('.thinking-menu [data-level="default"]').click();
		check(posts.at(-1)?.type === "setThinking" && posts.at(-1)?.level === "medium", "Role Default sent task, slow or catalogue effort instead of medium");
		event({ type: "thinking_level_changed", configured: "medium", thinkingLevel: "medium" });
		check(element(".thinking-setting").dataset.overridden === "false", "Role baseline medium was marked as an override");
		element<VscodeButton>(".thinking-btn").click();
		await updated();
		event({ type: "thinking_level_changed", configured: "auto", thinkingLevel: "xhigh", resolved: "high" });
		check(element(".thinking-btn").title.includes("Default: medium"), "Effective effort replaced role default");
		const other = { ...model, id: "other", thinkingDefaultLevel: "max" };
		send({ type: "state", state: { model: other, thinkingLevel: "auto" } });
		check(element(".thinking-btn").title.includes("Default: max"), "Another selected model inherited role suffix");
		await updated();
		check(element('.thinking-menu [data-level="default"]').getAttribute("role") === "menuitem", "Open menu lost default action role");
		send({ type: "state", state: { model: { provider: "other-provider", id: model.id, reasoning: true }, thinkingLevel: "auto" } });
		check(element(".thinking-btn").title.includes("Default: off"), "Same id in another provider inherited role suffix instead of global fallback");
		send({ type: "chatConfig", toolCardsCollapsed: true, sendWhileBusy: "steer", settingDefaults: { model: defaults.model, modelThinkingLevel: "medium" } });
		await updated();
		check(!document.querySelector('.thinking-menu [data-level="default"]'), "Unknown model default retained a stale role default");
		send({ type: "state", state: { model, thinkingLevel: "auto" } });
		await updated();
		check(element('.thinking-menu [data-level="default"]').getAttribute("role") === "menuitem", "Returning to configured model lost default role action");
		send({ type: "chatConfig", toolCardsCollapsed: true, sendWhileBusy: "steer", settingDefaults: { ...defaults, launchThinkingLevel: "high" } });
		await updated();
		check(element('.thinking-menu [data-level="default"]').getAttribute("role") === "menuitem", "Explicit --thinking did not retain default action role");
		send({ type: "chatConfig", toolCardsCollapsed: true, sendWhileBusy: "steer", settingDefaults: { ...defaults, launchThinkingLevel: "auto" } });
		await updated();
		check(element('.thinking-menu [data-level="default"]').getAttribute("role") === "menuitem", "Explicit auto did not retain default action role");
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
	});
	run("config_warnings_changed: complete warnings replace and empty snapshot clears surface", () => {
		event({ type: "config_warnings_changed", warnings: [{ source: "model", message: complete }] });
		includes(".config-warnings", complete);
		init([], { state: { ...baseState, configWarnings: [{ source: "model", message: complete }] } });
		includes(".config-warnings", complete);
		event({ type: "config_warnings_changed", warnings: [] });
		check(!document.querySelector(".config-warnings") || !text(".config-warnings").includes(complete), "Cleared warnings remain displayed");
	});
	run("goal_updated: goal status and objective update the actual goal surface and clear", () => {
		event({ type: "goal_updated", goal: { objective: complete, status: "active" } });
		const pill = [...document.querySelectorAll<HTMLElement>(".footer .pill")].find(node => node.textContent?.includes("goal:"));
		check(pill?.title === complete && pill.textContent?.includes("active"), "Goal surface lost objective/status");
		event({ type: "goal_updated", goal: null });
		check(!text(".footer").includes("goal:"), "Null goal did not clear goal surface");
		check(rows() === 0, "Goal state duplicated transcript output");
	});
	run("advisor_cost_changed: refreshed cost is visible without duplicate messages", () => {
		event({ type: "advisor_cost_changed" });
		send({ type: "meta", meta: { ...meta, id: currentId, cost: 1.25 } });
		element<VscodeButton>(".context-pill").click();
		includes('[data-usage-section="cost"]', "$1.25");
		send({ type: "meta", meta: { ...meta, id: currentId, cost: 2.5 } });
		includes('[data-usage-section="cost"]', "$2.50");
		check(!element("#usage-details").hidden && text(".footer .session-cost") === "Cost: $2.50", "Advisor refresh hid details or failed to update the footer cost");
		check(rows() === 0, "Advisor cost refresh added transcript output");
	});
	run("Footer counts distinct executing tools, not previews or retained tool events", () => {
		const counter = ".footer .tool-count";
		const call = { toolName: "bash", toolCallId: "first", args: {} };
		const second = { ...call, toolCallId: "second" };
		const start = { ...call, type: "tool_execution_start" };
		const end = { ...call, type: "tool_execution_end", isError: true };
		check(!document.querySelector(counter)?.checkVisibility(), "The Tools pill was visible while idle");
		event({ ...call, type: "tool_stream_update", update: {} });
		check(!document.querySelector(counter)?.checkVisibility(), "A preview showed the Tools pill");
		event(start);
		event(start);
		const pill = element(counter);
		check(pill.checkVisibility() && pill.textContent === "Tools: 1", "Expected one visible tool after a duplicate start");
		check(pill.getAttribute("title") === "Tool calls in-flight", "Missing Tools tooltip");
		event({ ...second, type: "tool_execution_update", partialResult: {} });
		check(text(counter) === "Tools: 2", "The second executing call was not counted");
		event(end);
		event({ ...call, type: "tool_execution_update", partialResult: {} });
		check(text(counter) === "Tools: 1", "The ended call survived or was revived by a late update");
		send({ type: "connection", connected: false });
		check(!document.querySelector(counter)?.checkVisibility(), "A disconnected count was presented as current");
		init([start, end], { runningTools: [second, { ...call, previewOnly: true }] });
		check(element(counter).checkVisibility() && text(counter) === "Tools: 1", "Reconnect did not show the current executing tool");
		init([start, end]);
		check(!document.querySelector(counter)?.checkVisibility(), "An authoritative empty snapshot left the Tools pill visible");
	});
	run("ttsr_triggered: injected rules disclose every rule field exactly once on replay", () => {
		const frame = { type: "ttsr_triggered", rules: [{ name: "Safety rule", content: complete, condition: "before edits", path: "rules/safety" }] };
		event(frame);
		includes(".note", "Injected rules");
		includes(".note", complete);
		includes(".note", "before edits");
		init([frame]);
		check(document.querySelectorAll(".note").length === 1, "Reconnect duplicated rule disclosure");
		includes(".note", complete);
	});
	run("todo_reminder: live and replayed reminders leave full-plan progress intact", () => {
		const unfinished = { content: complete, status: "in_progress" };
		const planState = { ...baseState, todoPhases: [{ name: "Rollout", tasks: [{ content: "Done task", status: "completed" }, unfinished] }] };
		const reminder = { type: "todo_reminder", todos: [unfinished], attempt: 1, maxAttempts: 5 };
		init([], { state: planState });
		event(reminder);
		includes(".todos", complete);
		includes(".todos", "Todos 1/2");
		includes(".footer", "Reminders: 1/5");
		check(element(".footer .runtime-status").getAttribute("title") === "Todo reminders, how many times a reminder has been sent", "Missing reminder tooltip");
		init([{ type: "todo_auto_clear" }, reminder], { conversationId: `${currentId}-replay`, state: planState });
		includes(".todos", "Todos 1/2");
		includes(".footer", "Reminders: 1/5");
		check(rows() === 0, "Todo reminder duplicated full plan into transcript");
	});
	run("Todo completion count preserves distinct accessible states, including legacy blocked", () => {
		const finished = [
			{ content: "Check references", status: "completed" },
			{ content: "Drop duplicate section", status: "abandoned" },
		];
		for (const nextStatus of ["blocked", "pending", "in_progress"]) {
			const tasks = [...finished, { content: "Translate examples", status: nextStatus }];
			send({ type: "state", state: { ...baseState, todoPhases: [{ name: "Rollout", tasks }] } });
			const details = element<HTMLDetailsElement>(".todos details");
			if (!details.open) element("summary", details).click();
			check(text(".todo-summary") === "Todos 2/3", `Incorrect finished Todo count with ${nextStatus} work`);
			for (const task of tasks) {
				const todo = [...details.querySelectorAll<HTMLElement>(".todo")].find(row => row.textContent?.includes(task.content));
				check(todo?.checkVisibility(), `Missing expanded Todo: ${task.content}`);
				const status = element(".sr-only", todo);
				const label = task.status.replace("_", " ");
				check(status.textContent?.trim().replace(/:$/, "").toLowerCase() === label && status.checkVisibility({ visibilityProperty: true }) &&
					!status.closest('[aria-hidden="true"]'), `No accessible ${label} status for ${task.content}`);
				check(element('[aria-hidden="true"]', todo).textContent?.trim(), `Decorative status glyph was not hidden for ${task.content}`);
			}
		}
		element(".todos summary").click();
	});
	run("a long active Todo leaves the collapsed count and chevron visible in a short panel, including with Find open", () => shortChat(async (doc, sendToChat) => {
		const active = `Prepare ${"translation".repeat(80)}TranslationEnd`;
		sendToChat({ type: "state", state: { ...baseState, todoPhases: [{ name: "Rollout", tasks: [
			{ content: "Finalize wording", status: "completed" }, { content: active, status: "in_progress" },
		] }] } });
		const todos = element(".todos", doc);
		const details = element<HTMLDetailsElement>("details", todos);
		const summary = element("summary", details);
		const count = element(".todo-summary", summary);
		const preview = element(".todo-current", summary);
		const chevron = element(".todo-chevron", summary);
		check(!details.open && todos.scrollTop === 0 && count.textContent === "Todos 1/2" && isHit(count) && isHit(chevron),
			`The long collapsed Todo pushed the count or chevron outside the visible panel: open=${details.open}; scroll=${todos.scrollTop}; count=${count.textContent}; viewport=${doc.defaultView?.innerWidth}×${doc.defaultView?.innerHeight}; ${boxDetails(todos)}; ${boxDetails(count)}; ${boxDetails(chevron)}`);
		check(preview.scrollWidth > preview.clientWidth && getComputedStyle(preview).textOverflow === "ellipsis", "The active Todo preview was not ellipsized");
		const chatWindow = doc.defaultView!;
		const frame = chatWindow.frameElement;
		check(frame instanceof HTMLIFrameElement, "The short Todo fixture must run inside a resizable panel");
		const originalHeight = frame.height;
		frame.height = "250";
		const chatFrames = Reflect.get(chatWindow, "testFrames") as typeof frames;
		const renderFrame = Reflect.get(chatWindow, "testNativeRequestAnimationFrame") as typeof requestAnimationFrame;
		const history = ["Findable reading marker", ...Array.from({ length: 28 }, (_, i) => `Retained context paragraph ${i}`)].join("\n\n");
		sendToChat({ type: "event", ev: { type: "message_end", messageId: "short-todo-find-history", message: { role: "assistant", content: history } } });
		const transcript = element(".transcript", doc);
		const field = element<VscodeTextfield>(".find-input", doc);
		field.value = "Findable reading marker";
		doc.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true }));
		for (let i = 0; i < 10 && !doc.querySelector(".transcript mark.current"); i++) {
			const { promise, resolve } = Promise.withResolvers<void>();
			renderFrame(() => resolve());
			await promise;
			flush(chatFrames);
		}
		await field.updateComplete;
		const focused = () => doc.activeElement;
		check(element(".find-bar", doc).checkVisibility() && focused() === field && doc.querySelector(".transcript mark.current")?.textContent === "Findable reading marker",
			"Find in the short Todo panel did not focus the field and select the transcript match");
		const scrollTop = transcript.scrollTop;
		const maxScroll = transcript.scrollHeight - transcript.clientHeight;
		transcript.scrollTop = scrollTop < maxScroll ? Math.min(scrollTop + 40, maxScroll) : Math.max(0, scrollTop - 40);
		transcript.dispatchEvent(new Event("scroll"));
		flush(chatFrames);
		check(transcript.clientHeight > 0 && transcript.scrollTop !== scrollTop, `Find left Conversation without usable scrolling: height=${transcript.clientHeight}, scroll=${transcript.scrollTop}, previous=${scrollTop}, max=${maxScroll}`);
		if (!isHit(count) || !isHit(chevron)) summary.scrollIntoView({ block: "nearest" });
		check(!details.open && count.textContent === "Todos 1/2" && isHit(count) && isHit(chevron) && transcript.getBoundingClientRect().bottom <= todos.getBoundingClientRect().top + 1,
			`Find clipped or covered the collapsed Todo controls: ${boxDetails(transcript)}; ${boxDetails(todos)}; ${boxDetails(count)}; ${boxDetails(chevron)}`);
		element('.find-bar [aria-label="Close find"]', doc).click();
		frame.height = originalHeight;
		flush(chatFrames);
		summary.focus();
		check(focused() === summary, "The Todo disclosure could not take keyboard focus");
		summary.click();
		const row = element(".todo.in_progress", details);
		check(details.open && row.textContent?.includes(active), "The expanded Todo omitted part of the task");
		readEnding(todos, row, "TranslationEnd");
	}));
	run("opening a long Todos list in a short pane only scrolls the list", () => shortChat((doc, sendToChat) => {
		const tasks = Array.from({ length: 23 }, (_, i) => ({ content: `Review checklist item ${i + 1}`, status: "pending" }));
		sendToChat({ type: "state", state: { ...baseState, todoPhases: [{ name: "Rollout", tasks }] } });
		const todos = element(".todos", doc);
		const details = element<HTMLDetailsElement>("details", todos);
		const summary = element("summary", details);
		const composer = element(".composer", doc);
		const page = doc.scrollingElement!;
		const frame = doc.defaultView!.frameElement as HTMLIFrameElement;
		// Measure the collapsed layout below its minimum, then give Todos room for a few rows, not its full cap.
		frame.height = String(page.scrollHeight + 48);
		check(page.scrollHeight <= page.clientHeight + 1 && isHit(summary), "The collapsed Todo panel did not fit the fixture");
		summary.focus();
		summary.click();
		check(details.open && doc.activeElement === summary && isHit(summary), "Expanding Todos lost the disclosure or its focus");
		check(todos.scrollHeight > todos.clientHeight && page.scrollHeight <= page.clientHeight + 1,
			`Expanding Todos made the pane scroll: pane=${page.scrollHeight}/${page.clientHeight}, list=${todos.scrollHeight}/${todos.clientHeight}; ${[...element("#app", doc).children].map(node => `${node.className}/${node.getBoundingClientRect().height}/${getComputedStyle(node).flexShrink}`).join(", ")}; ${boxDetails(element("#app", doc))}`);
		readEnding(todos, element(".todo:last-child", details), "Review checklist item 23");
		check(todos.scrollTop > 0 && page.scrollTop === 0 && composer.getBoundingClientRect().bottom <= page.clientHeight + 1,
			"Reading the last Todo moved the pane or pushed the composer out of view");
	}, 100, 390));
	run("todo_auto_clear: mirrored plan and reminder status clear", () => {
		init([], { state: { ...baseState, todoPhases: [{ name: "Plan", tasks: [{ content: "Work", status: "pending" }] }] } });
		event({ type: "todo_reminder", todos: [{ content: "Work", status: "pending" }], attempt: 1, maxAttempts: 3 });
		event({ type: "todo_auto_clear" });
		check(element(".todos").classList.contains("hidden"), "Auto clear left plan visible");
		check(!text(".footer").includes("Reminders:"), "Auto clear left reminder active");
		check(rows() === 0, "Auto clear added transcript noise");
	});
	run("irc_message: native replay reconciles delivery identity and keeps peer reports distinct and inert", () => {
		const body = `${complete}\n<literal> https://example.com/report`;
		const message = { role: "custom", customType: "irc:incoming", timestamp: 23, content: "harness envelope", display: true, details: { id: "delivery-1", from: "Alice", message: body } };
		const frame = { type: "irc_message", message };
		const relay = { type: "irc_message", message: { ...message, customType: "irc:relay", details: { from: "A.Child", to: "Builder", body: "Peer traffic" } } };
		const native = { ...message, timestamp: 24 };
		const malformed = { type: "irc_message", message: { role: "assistant", content: "must not promote" } };
		event(frame);
		event(relay);
		event({ type: "message_end", messageId: "native", message: native });
		event(malformed);
		function assertCommunication(): void {
			const transcript = element(".transcript");
			check(transcript.querySelectorAll("details.note").length === 2, "Same-time peer report collided or live/native delivery duplicated");
			check(text(".transcript").split(body).length === 2, "IRC literal body was lost or duplicated");
			for (const expected of ["Alice", "This session", "A.Child", "Builder", "Peer traffic"]) includes(".transcript", expected);
			check(!transcript.querySelector("a, literal, .subagent, .assistant"), "IRC created a link, HTML, child transcript or assistant row");
			check(!text(".transcript").includes("harness envelope"), "Model-facing wrapper shown instead of the received body");
		}
		assertCommunication();
		init([frame, relay, malformed], { messages: [native] });
		assertCommunication();
	});
	run("IRC: hidden child intake becomes only a consumed parent steering disclosure", () => {
		const id = "RelayWorker";
		const nested = (ev: Record<string, unknown>): void => event({ type: "subagent_event", payload: { id, event: ev } });
		event({ type: "subagent_lifecycle", payload: { id, status: "started", agent: "task" } });
		nested({ type: "irc_message", message: { role: "custom", customType: "irc:incoming", display: false, timestamp: 30, content: "hidden intake", details: { id: "parent-1", from: "Lead", message: "hidden intake", fromParent: true } } });
		check(!document.querySelector(".irc-note"), "Hidden parent intake created a disclosure");
		nested({ type: "message_end", messageId: "steer-1", message: { role: "user", attribution: "agent", steering: true, timestamp: 30, content: "steering wrapper", parentIrc: { from: "Lead", body: "Apply the review notes" } } });
		const owned = '.transcript > .sa-entry[data-agent-id="RelayWorker"]:not(.hidden):not([hidden])';
		const row = element<HTMLDetailsElement>(`${owned} details.irc-note`);
		check(!row.open, "Parent steering was not collapsed by default");
		const summary = row.querySelector("summary")!;
		check(summary.textContent?.includes("To: Task: RelayWorker"), "Parent steering did not identify its task recipient in the card header");
		check(!element(owned).querySelector(":scope > .sa-entry-label:not([hidden])"), "Parent steering showed a detached task pill");
		summary.click();
		check(row.open, "Parent steering disclosure did not open");
		for (const expected of ["Parent steering", "Lead", "Apply the review notes"]) includes(".irc-note", expected);
		check(!document.querySelector(".transcript > .irc-note") && !element(owned).textContent?.includes("steering wrapper"), "Parent steering escaped its owner or rendered the model wrapper");
	});
	run("notice: severity source complete Markdown and replay survive", () => {
		const frame = { type: "notice", level: "warning", source: "runtime-source", markdown: true, message: `**Important** ${complete}` };
		event(frame);
		includes(".notice.warning", complete);
		check(element(".notice.warning").dataset.source === "runtime-source", "Notice lost source attribution");
		check(document.querySelector(".notice.warning strong")?.textContent === "Important", "Notice Markdown was not rendered");
		init([frame]);
		check(document.querySelectorAll(".notice.warning").length === 1, "Replay duplicated notice");
		includes(".notice.warning", complete);
	});
	run("queue_update: a short panel keeps prompt disclosures and every pending removal reachable without displacing chat", () => shortChat(async (doc, sendToChat, chatPosts) => {
		const transcript = pauseShortTranscript(doc, sendToChat);
		const transcriptTop = transcript.scrollTop;
		const adopted = `Review ${"adopted".repeat(70)}AdoptedEnd`;
		const pending = `Inspect ${"pending".repeat(70)}PendingEnd`;
		const followUp = ["Review links", "Review snippets", "Review footnotes", "Review examples", "Review title"];
		sendToChat({ type: "event", ev: { type: "queue_update", steering: [adopted, pending], followUp, liveSteered: 1 } });
		const queue = element(".queue", doc);
		const input = element<VscodeTextarea>(".input", doc);
		const [adoptedChip, pendingChip, ...followUpChips] = queue.querySelectorAll<HTMLElement>(".qchip");
		check(adoptedChip && pendingChip && followUpChips.length === followUp.length, "Queued messages disappeared before activation");
		check(!adoptedChip.querySelector(".x"), "Adopted steering presented a remove action");
		const composerVisible = () => transcript.clientHeight >= 55 && isHit(transcript) && isHit(input);
		check(queue.scrollHeight > queue.clientHeight, `Queue did not overflow locally: ${queue.scrollHeight}px of content in a ${queue.clientHeight}px scrollport`);
		check(composerVisible(), `Queue displaced chat or input: transcript ${transcript.clientHeight}px (hit: ${isHit(transcript)}), editor ${input.getBoundingClientRect().top}–${input.getBoundingClientRect().bottom}px (hit: ${isHit(input)}), viewport ${doc.defaultView?.innerHeight}px`);
		for (const [chip, ending] of [[adoptedChip, "AdoptedEnd"], [pendingChip, "PendingEnd"]] as const) {
			const disclosure = element<HTMLDetailsElement>("details", chip);
			const summary = element("summary", disclosure);
			summary.focus();
			check(doc.activeElement === summary && isHit(summary) && !disclosure.open, `The collapsed prompt was not reachable: ${ending}`);
			const preview = element(".qchip-text", summary);
			check(preview.scrollWidth > preview.clientWidth && getComputedStyle(preview).textOverflow === "ellipsis", `The long queued prompt did not stay compact: ${ending}`);
			summary.click();
			check(disclosure.open, `The prompt did not open: ${ending}`);
			readEnding(queue, preview, ending);
			check(composerVisible(), "Expanding a long prompt displaced chat or the composer");
			summary.focus();
			summary.click();
		}
		for (const [chip, message] of [[pendingChip, pending] as const, ...followUpChips.map((chip, i) => [chip, followUp[i]] as const)]) {
			const remove = element<VscodeButton>(".x", chip);
			await remove.updateComplete;
			remove.focus();
			check(doc.activeElement === remove && remove.tabIndex >= 0 && isHit(remove), `Unable to reach Remove for ${message}`);
			check(isHit(element("summary", chip)), "Remove was not visible beside its collapsed prompt");
			if (chip === pendingChip) remove.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
			else remove.click();
			const post = chatPosts.filter(sent => sent.type === "removeQueued").at(-1);
			check(post?.text === message && post?.queue === (chip === pendingChip ? "steering" : "followUp"), "Remove targeted the wrong queued message");
		}
		check(chatPosts.filter(post => post.type === "removeQueued").length === followUp.length + 1, "A Remove activation posted more than once");
		check(queue.scrollTop > 0 && queue.scrollWidth <= queue.clientWidth + 1, "Reaching all removals required scrolling outside the queue");
		check(transcript.scrollTop === transcriptTop && !doc.scrollingElement?.scrollTop && composerVisible(), "Reading or operating the queue moved the transcript or input");
		input.focus();
		check(doc.activeElement === input, "The composer was not focusable after operating the queue");
	}));

	run("equivalent queue state preserves the selected Remove; acknowledgements advance, backtrack, or return to input", async () => {
		const first = "First steering";
		const middle = "Middle steering";
		const next = "Next steering";
		const last = "Last follow-up";
		const state = { ...baseState, queuedMessages: { steering: [first, middle, next], followUp: [last], liveSteered: 0 } };
		const queue = (steering: string[], followUp: string[], liveSteered = 0): void => event({ type: "queue_update", steering, followUp, liveSteered });
		const removes = () => [...document.querySelectorAll<VscodeButton>(".queue .qchip .x")];
		const focused = () => document.activeElement;
		send({ type: "state", state });
		draft("Retain this unrelated draft");
		await updated();
		const input = element<VscodeTextarea>(".input");
		const editor = input.wrappedElement;
		editor.setSelectionRange(7, 11, "backward");
		const [, selected] = removes();
		check(selected, "The middle pending removal is missing");
		selected.focus();
		send({ type: "state", state: structuredClone(state) });
		queue([first, middle, next], [last]);
		await updated();
		check(focused() === selected && selected.isConnected, "Equivalent state detached the focused Remove");
		selected.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		check(posts.some(post => post.type === "removeQueued" && post.text === middle && post.queue === "steering"), "The focused Remove lost its selected message after refresh");
		check(removes().length === 4 && focused() === selected, "An unacknowledged request removed its row or moved focus");
		queue([first, next], [last]);
		await updated();
		check(focused() === removes()[1] && focused()?.closest(".qchip")?.textContent?.includes(next), "Removing the selected message did not focus the next pending Remove");
		const lastRemove = removes().at(-1);
		check(lastRemove, "The last pending removal is missing");
		lastRemove.focus();
		lastRemove.click();
		queue([first, next], []);
		await updated();
		check(focused() === removes().at(-1) && focused()?.closest(".qchip")?.textContent?.includes(next), "Removing the last message did not focus the previous pending Remove");
		const firstRemove = removes()[0];
		check(firstRemove, "The first steering removal is missing");
		firstRemove.focus();
		queue([first, next], [], 1);
		await updated();
		check(!firstRemove.isConnected && removes().length === 1 && focused() === removes()[0] &&
			focused()?.closest(".qchip")?.textContent?.includes(next), "Adoption did not advance from the retained chip to the next pending Remove");
		queue([first, next], [], 2);
		await updated();
		check(!removes().length && focused() === input, "Adopting the remaining messages did not return focus to the composer");
		check(editor.value === "Retain this unrelated draft" && editor.selectionStart === 7 && editor.selectionEnd === 11 &&
			editor.selectionDirection === "backward", "Queue focus handoff changed the draft or its selection");
		noSubmission();
	});

	run("returned steering preserves focus on the original last pending duplicate", async () => {
		const steering = ["Repeated steering", "Other steering", "Repeated steering"];
		event({ type: "queue_update", steering, followUp: [], liveSteered: 1 });
		await updated();
		check(!document.querySelector(".qchip:first-child .x"), "The first steering prompt should be adopted before it is returned");
		const selected = element<VscodeButton>(".qchip:last-child .x");
		selected.focus();
		event({ type: "queue_update", steering: [...steering], followUp: [], liveSteered: 0 });
		await updated();
		check(document.querySelectorAll(".qchip .x").length === 3 && document.activeElement === selected &&
			selected === element(".qchip:last-child .x"), "Returning the first duplicate moved focus away from the original last pending prompt");
	});

	run("offline queue removals do not post; init and reset replace prior queue state even with older replay", async () => {
		const stale = { type: "queue_update", steering: ["Old steering"], followUp: ["Old follow-up"], liveSteered: 0 };
		const fresh = { steering: ["Adopted in snapshot", "Pending in snapshot"], followUp: [], liveSteered: 1 };
		event(stale);
		send({ type: "state", state: { ...baseState, queuedMessages: { steering: ["Superseded state prompt"], followUp: [] } } });
		check(!text(".queue").includes("Superseded state prompt"), "A stale state frame replaced the live queue");
		await updated();
		element<VscodeButton>(".qchip .x").click();
		const requests = () => posts.filter(post => post.type === "removeQueued");
		check(requests().length === 1 && requests()[0].text === "Old steering", "Connected removal did not target the queued steering");
		send({ type: "connection", connected: false });
		await updated();
		includes(".queue", "Old steering");
		const offlinePrompt = element<HTMLDetailsElement>(".qchip details");
		const disclosure = element("summary", offlinePrompt);
		disclosure.focus();
		check(document.activeElement === disclosure, "Disconnect made a pending message's disclosure unreachable");
		disclosure.click();
		check(offlinePrompt.open, "Pending text could not be expanded while offline");
		const offline = [...document.querySelectorAll<VscodeButton>(".qchip .x")];
		check(offline.length === 2 && offline.every(remove => remove.disabled && remove.tabIndex < 0), "Offline pending rows still offered removal");
		for (const remove of offline) {
			remove.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
			remove.click();
		}
		check(requests().length === 1, "Offline activation submitted a new removal");
		init([stale], { connected: false, state: { ...baseState, queuedMessages: fresh } });
		await updated();
		includes(".queue", "Adopted in snapshot");
		includes(".queue", "Pending in snapshot");
		check(!text(".queue").includes("Old") && !document.querySelector(".qchip:first-child .x") &&
			element<VscodeButton>(".qchip .x").disabled, "Offline init did not honor snapshot queue, adoption, or availability");
		init([], { state: { ...baseState, queuedMessages: fresh } });
		await updated();
		const remove = element<VscodeButton>(".qchip .x");
		check(!remove.disabled && requests().length === 1, "Reconnect did not re-enable removal or replayed an old request");
		remove.click();
		check(requests().length === 2 && requests()[1].text === "Pending in snapshot", "Reconnect removal did not target the current queue");
		const reset = (conversationId: string, state: Record<string, unknown>, runtimeEvents: Array<Record<string, unknown>> = []): void => {
			send({ type: "reset", conversationId, state, messages: [], subagents: [], changes: [], diffGeneration: 0, inlineDiffSources: [], inflight: null, runningTools: [], presentation: { statuses: {}, widgets: {} }, runtimeEvents });
		};
		const empty = { steering: [], followUp: [], liveSteered: 0 };
		event({ type: "queue_update", ...empty });
		check(!element(".queue").checkVisibility(), "The live queue update did not clear the pending prompt");
		reset(currentId, { ...baseState, queuedMessages: fresh });
		includes(".queue", "Pending in snapshot");
		send({ type: "state", state: { ...baseState, queuedMessages: empty } });
		check(!element(".queue").checkVisibility() && !document.querySelector(".qchip .x"), "The correcting state could not clear a phantom prompt after a same-conversation reset");
		reset(`${currentId}-replacement`, { ...baseState, queuedMessages: { steering: [], followUp: ["Replacement follow-up"] } });
		check(document.querySelectorAll(".qchip").length === 1 && text(".queue").includes("Replacement follow-up"), "Reset without queue replay retained stale chips");
		reset(`${currentId}-empty`, baseState, [stale]);
		check(!element(".queue").checkVisibility() && !document.querySelector(".qchip .x"), "An older replayed queue overrode the empty reset snapshot");
	});

	run("prompt_result: pending work stays busy and terminal admission error settles", () => {
		event({ type: "agent_start" });
		event({ type: "prompt_result", status: "aborted", sessionSettled: false, agentInvoked: false });
		check(document.querySelector(activityRow), "Pending prompt result settled session");
		event({ type: "prompt_result", status: "error", sessionSettled: true, agentInvoked: false, error: { message: complete } });
		check(!document.querySelector(activityRow), "Terminal prompt result did not settle");
		includes(".notice.error", complete);
	});
	run("session_settled: true settlement clears busy controls without a transcript row", () => {
		event({ type: "agent_start" });
		event({ type: "agent_end", isTerminal: false });
		event({ type: "session_settled" });
		check(!document.querySelector(activityRow), "True settlement left agent busy");
		check(!document.querySelector(".footer .elapsed"), "True settlement left elapsed time in the footer");
		check(rows() === 0, "Settlement created transcript noise");
	});
	run("ready: host handshake does not falsely settle existing work or add transcript rows", () => {
		event({ type: "agent_start" });
		event({ type: "ready", protocolVersion: 1 });
		check(document.querySelector(activityRow), "Handshake falsely settled work");
		check(rows() === 0, "Handshake created transcript output");
	});
	run("response: failed command diagnostics reach the consumer without a successful-result row", () => {
		event({ type: "response", id: "failed-command", command: "compact", success: false, error: complete });
		includes(".notice.error", complete);
		const before = rows();
		event({ type: "response", id: "successful-command", command: "get_state", success: true, data: {} });
		check(rows() === before, "Successful control response duplicated output");
	});
	run("rpc_frame_error: complete transport error and disconnected state remain visible", () => {
		event({ type: "rpc_frame_error", originalType: "message_update", error: complete });
		send({ type: "connection", connected: false });
		includes(".notice.error", complete);
		check(!element(".banner").classList.contains("hidden"), "Transport loss was hidden");
		includes(".banner", "Connection lost");
	});
	run("extension_error: full actionable error survives reconnect", () => {
		const frame = { type: "extension_error", extensionPath: "/extensions/broken", event: "tool_result", error: complete };
		event(frame);
		includes(".notice.error", complete);
		init([frame]);
		check(document.querySelectorAll(".notice.error").length === 1, "Reconnect duplicated extension error");
		includes(".notice.error", complete);
	});
	run("available_commands_update: projected catalog changes composer completions without a row", () => {
		event({ type: "available_commands_update", commands: [{ name: "newcommand", description: "Fresh runtime command" }] });
		send({ type: "commands", commands: [{ name: "newcommand", description: "Fresh runtime command" }] });
		draft("/newc");
		includes(".popup", "newcommand");
		check(rows() === 0, "Command catalog appeared in transcript");
	});
	run("command_output: complete command text survives snapshot replay without duplication", () => {
		const frame = { type: "command_output", text: complete };
		event(frame);
		check(text(".command-output") === complete, "Command output was modified");
		init([frame]);
		check(document.querySelectorAll(".command-output").length === 1, "Replay duplicated command output");
		check(text(".command-output") === complete, "Replay lost command output");
	});
	run("session_info_update: metadata title changes while conversation remains isolated", () => {
		event({ type: "session_info_update", sessionId: currentId, title: "Renamed session" });
		send({ type: "meta", meta: { ...meta, id: currentId, title: "Renamed session" } });
		includes(".header", "Renamed session");
		check(rows() === 0, "Title change created transcript output");
	});

	run("live_phase: active voice phases update capture controls without adding chat rows", () => {
		for (const [phase, label] of [["connecting", "Connecting"], ["listening", "Listening"], ["speaking", "Speaking"], ["muted", "Muted"]]) {
			event({ type: "live_phase", phase });
			includes(".vb-phase", label);
		}
		check(!element(".voicebar").classList.contains("hidden"), "Voice capture surface is hidden");
		check(rows() === 0, "Phase transitions duplicated conversation");
	});
	for (const [label, title, command] of [
		["Mute", "Mute or unmute the microphone", "voiceMute"],
		["End", "End voice mode", "voiceStop"],
	] as const) {
		run(`voice ${label} stays focused and activates after partial and phase updates`, async () => {
			event({ type: "live_phase", phase: "listening" });
			const selector = `.voicebar vscode-button[title="${title}"]`;
			const button = element<VscodeButton>(selector);
			await button.updateComplete;
			button.focus();
			check(document.activeElement === button, `Could not focus ${label}`);
			event({ type: "live_transcript", role: "user", turn: 1, text: "Still talking", final: false });
			check(element(selector) === button && document.activeElement === button, `Partial update displaced focused ${label}`);
			includes(".vb-line.user", "Still talking");
			event({ type: "live_phase", phase: label === "Mute" ? "muted" : "speaking" });
			await updated();
			check(document.activeElement === button && element(selector) === button && !button.disabled, `Phase update displaced or disabled focused ${label}`);
			check(text(selector) === (label === "Mute" ? "Unmute" : label), "Phase update did not update the control in place");
			button.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
			check(posts.filter(post => post.type === "command" && post.name === command).length === 1, `Focused ${label} did not activate exactly once`);
			if (command === "voiceStop") {
				event({ type: "live_end" });
				check(document.activeElement === element(".voice-btn") && !element(".voicebar").checkVisibility(), "Ending voice did not return focus to the start control");
			}
		});
	}
	run("live_phase: error clears the active microphone and controls before a terminal diagnostic arrives", async () => {
		const mic = element(".voice-btn");
		event({ type: "live_phase", phase: "connecting" });
		await updated();
		const end = element('.voicebar [title="End voice mode"]');
		check(mic.classList.contains("active"), "Connecting capture did not activate the mic");
		end.focus();
		event({ type: "live_phase", phase: "error" });
		event({ type: "live_levels", input: 0.5, output: 0.5 });
		check(!mic.classList.contains("active") && element(".voicebar").classList.contains("hidden") && !document.querySelector(".voicebar button, .voicebar vscode-button"), "Failed capture still offered Mute or End");
		check(document.activeElement === mic, "Teardown lost focus from a removed voice control");
		check(rows() === 0, "The error phase duplicated the terminal diagnostic");
		event({ type: "live_phase", phase: "connecting" });
		check(mic.classList.contains("active") && !element(".voicebar").classList.contains("hidden"), "A new attempt did not restore capture controls");
	});
	run("live_levels: microphone and speaker meters both receive real levels", () => {
		event({ type: "live_phase", phase: "listening" });
		event({ type: "live_levels", input: 0.125, output: 0.0625 });
		check(element(".vb-level:not(.vb-output) > span").style.width === "50%", "Input meter lost its level");
		check(element(".vb-output > span").style.width === "25%", "Output meter lost its level");
	});
	run("live_transcript: accumulated turn replacement preserves full final voice text", () => {
		event({ type: "live_phase", phase: "listening" });
		event({ type: "live_transcript", role: "user", turn: 1, text: "old preview", final: false });
		event({ type: "live_transcript", role: "user", turn: 1, text: complete, final: true });
		includes(".vb-line.user", complete);
		check(document.querySelectorAll(".vb-line.user").length === 1 && !text(".vb-text").includes("old preview"), "Voice preview was appended instead of replaced");
	});
	run("live_end: teardown retains partial conversation and complete error", () => {
		event({ type: "live_phase", phase: "listening" });
		event({ type: "live_transcript", role: "assistant", turn: 1, text: complete, final: false });
		const message = { role: "custom", customType: "pilot-voice", display: true, messageId: "voice-ended", timestamp: 1, record: { id: "voice-ended", status: "error", turns: [{ role: "assistant", turn: 1, text: complete, final: false }], error: "Microphone disconnected" }, content: `Voice conversation · error\n${complete}\nMicrophone disconnected` };
		event({ type: "message_end", messageId: message.messageId, message });
		event({ type: "live_end", error: "Microphone disconnected" });
		check(element(".voicebar").classList.contains("hidden"), "Voice controls survived termination");
		const history = element<HTMLDetailsElement>(".pilot-voice");
		history.open = true;
		includes(".pilot-voice .record-error", "Microphone disconnected");
		includes(".pilot-voice .record-turn pre", complete);
		check(rows() === 1, "Raw live_end duplicated normalized transcript authority");
	});
	run("normalized voice history: every turn survives updates reconnect and legacy raw replay", () => {
		const turns = Array.from({ length: 6 }, (_, index) => ({ role: index % 2 ? "assistant" : "user", turn: Math.floor(index / 2), text: `${index} ${complete}`, final: index < 5 }));
		const message = { role: "custom", customType: "pilot-voice", display: true, messageId: "voice-history", timestamp: 10, record: { id: "voice-history", status: "running", turns }, content: turns.map(turn => turn.text).join("\n") };
		event({ type: "message_end", messageId: message.messageId, message });
		const history = element<HTMLDetailsElement>(".pilot-voice");
		check(history.dataset.status === "running" && text(".pilot-voice .record-status") === "Listening", "Active voice must display Listening while keeping the native running state");
		history.open = true;
		const fallback = element<HTMLDetailsElement>(".record-fallback");
		fallback.open = true;
		const pane = element(".record-turn pre");
		pane.scrollTop = 40;
		const top = pane.scrollTop;
		const range = document.createRange();
		range.setStart(pane.firstChild!, 2); range.setEnd(pane.firstChild!, 12);
		window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(range);
		const selected = window.getSelection()!.toString();
		const ended = { ...message, record: { ...message.record, status: "interrupted", turns: [...turns.slice(0, 5), { ...turns[5], text: "corrected partial", final: false }] }, content: "Full interrupted voice history" };
		event({ type: "message_end", messageId: ended.messageId, message: ended });
		check(element(".pilot-voice") === history && element(".record-turn pre") === pane && history.open && fallback.open, "Voice update replaced owned DOM or disclosure state");
		check(pane.scrollTop === top && window.getSelection()!.toString() === selected, "Voice update lost selection or local scroll");
		check(document.querySelectorAll(".record-turn").length === 6, "Voice history clipped to the control bar tail");
		for (let index = 0; index < 5; index++) check(document.querySelectorAll(".record-turn pre")[index].textContent === turns[index].text, "Voice history lost full turn content");
		includes('.record-turn[data-turn="assistant:2"]', "partial");
		includes('.record-turn[data-turn="assistant:2"] pre', "corrected partial");
		init([{ type: "live_end", error: "legacy raw error" }], { messages: [ended] });
		check(element(".pilot-voice") === history && history.open && fallback.open && pane.scrollTop === top, "Reconnect lost voice reader state");
		check(rows() === 2 && text(".transcript").includes("legacy raw error"), "Unassociated raw failure must remain separate diagnostic evidence");
		check(document.querySelectorAll(".pilot-voice .record-turn").length === 6, "Turnless raw failure must not invent conversational turns");
		event({ type: "message_end", messageId: message.messageId, message });
		check(history.getAttribute("data-status") === "interrupted", "Stale running record regressed terminal voice history");
		window.getSelection()!.removeAllRanges();
	});
	run("raw historical voice: connecting boundaries preserve reused turn numbers and canonical upgrade removes fallback", () => {
		const prefix = [{ type: "live_phase", phase: "connecting", voiceSegment: "first-segment" }, { type: "live_transcript", voiceSegment: "first-segment", role: "assistant", turn: 0, text: "Retained first recording prefix", final: false }];
		init(prefix);
		const first = element<HTMLDetailsElement>(".pilot-voice"); first.open = true;
		check(element(".voicebar").classList.contains("hidden"), "Raw replay must not activate microphone controls");
		event({ type: "live_phase", phase: "connecting", voiceSegment: "second-segment" });
		event({ type: "live_transcript", voiceSegment: "second-segment", role: "assistant", turn: 0, text: "Second actual recording", final: true });
		check(document.querySelectorAll(".pilot-voice").length === 2, "Actual connecting boundary must create separate recording history");
		check(first.querySelector(".record-turn pre")?.textContent === "Retained first recording prefix", "Turn reuse overwrote earlier recording prefix");
		event({ type: "live_end" });
		check(first.querySelector(".record-turn pre")?.textContent === "Retained first recording prefix", "Later end lost retained prefix");
		const canonical = { role: "custom", customType: "pilot-voice", display: true, messageId: "canonical-first", record: { id: "canonical-first", voiceSegment: "first-segment", status: "interrupted", turns: [{ role: "assistant", turn: 0, text: "Retained first recording prefix", final: false }] }, content: "Canonical retained first recording prefix" };
		init(prefix, { messages: [canonical] });
		check(document.querySelectorAll(".pilot-voice").length === 2, "Canonical snapshot replaces matching fallback without deleting unrelated retained recording");
		check(!document.querySelector(".pilot-voice button, .pilot-voice audio, .pilot-voice video"), "Recovered history must remain inert");
	});
	run("voice availability follows authoritative reconnect and reset without disturbing connected refresh", async () => {
		const segment = { voiceSegment: "remote-voice" };
		const listening = { type: "live_phase", phase: "listening", ...segment };
		const history = [
			{ type: "live_phase", phase: "connecting", ...segment }, listening,
			{ type: "live_transcript", role: "user", turn: 0, text: "Keep the remote turn", final: true, ...segment },
		];
		const mic = element<VscodeButton>(".voice-btn");
		const endSelector = '.voicebar vscode-button[title="End voice mode"]';
		const bar = element(".voicebar");
		const noControls = () => !bar.checkVisibility() && !bar.querySelector("vscode-button, button");
		const presentation = { statuses: {}, widgets: {} };
		event(listening);
		const end = element<VscodeButton>(endSelector);
		await end.updateComplete;
		end.focus();
		check(document.activeElement === end, "Could not focus the initial End control");
		init(history);
		await updated();
		check(bar.checkVisibility() && element(endSelector) === end && document.activeElement === end, "Connected same-conversation refresh displaced active voice controls");
		includes(".vb-phase", "Listening");
		send({ type: "connection", connected: false });
		await updated();
		check(noControls() && mic.disabled && mic.tabIndex === -1, "Disconnected voice still offered live commands");
		mic.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		check(!posts.some(post => post.type === "command" && post.name === "voiceStart"), "Disconnected microphone dispatched a start");
		init(history, { presentation: { ...presentation, voicePhase: "muted" } });
		const restoredEnd = element<VscodeButton>(endSelector);
		await restoredEnd.updateComplete;
		check(restoredEnd.checkVisibility() && text('.voicebar vscode-button[title="Mute or unmute the microphone"]') === "Unmute", "Authoritative muted reconnect did not restore End and Unmute");
		restoredEnd.focus();
		check(document.activeElement === restoredEnd && !restoredEnd.disabled, "Restored End was not focusable and enabled");
		restoredEnd.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		check(posts.filter(post => post.type === "command" && post.name === "voiceStop").length === 1, "Restored End did not dispatch exactly one command");
		send({ type: "connection", connected: false });
		init([...history, { type: "live_end", ...segment }], { presentation: { ...presentation, voicePhase: null } });
		check(noControls() && !mic.disabled, "Ended remote voice was restored as active after reconnect");
		includes(".pilot-voice .record-turn pre", "Keep the remote turn");
		send({ type: "connection", connected: false });
		init(history);
		check(noControls(), "Legacy historical replay resurrected stale microphone controls without live state");
		event({ type: "live_phase", phase: "listening", voiceSegment: "fresh-live-voice" });
		check(element(endSelector).checkVisibility(), "Current live voice phase did not restore capture controls");
		init(history, { presentation: { ...presentation, voicePhase: null } });
		check(noControls(), "An explicit inactive refresh did not retire active controls while connected");
		event({ type: "live_phase", phase: "listening", voiceSegment: "reset-live-voice" });
		check(element(endSelector).checkVisibility(), "Capture was not active before changing conversations");
		send({ type: "reset", conversationId: `${currentId}-replacement`, messages: [], subagents: [], state: baseState, changes: [], diffGeneration: 0, inlineDiffSources: [], inflight: null, runningTools: [], presentation, runtimeEvents: [] });
		check(noControls() && !document.querySelector(".pilot-voice"), "Replacement conversation inherited stale live or historical voice");
	});
	run("wrong-job task evidence cannot create subagents or mutate settled invocation", () => {
		event({ type: "tool_execution_start", toolCallId: "guarded-task", toolName: "task", args: {} });
		event({ type: "tool_execution_end", toolCallId: "guarded-task", toolName: "task", result: { content: "Accepted owner", details: { async: { jobId: "owned", state: "running" } } } });
		const forged = { async: { jobId: "foreign", state: "completed" }, progress: [{ id: "forged-progress", status: "running" }], results: [{ id: "forged-result", output: "Forged output" }] };
		event({ type: "tool_execution_update", toolCallId: "guarded-task", toolName: "task", isError: true, partialResult: { content: "Forged output", details: forged } });
		event({ type: "message_end", messageId: "forged-task-result", message: { role: "toolResult", toolCallId: "guarded-task", toolName: "task", isError: true, content: "Forged output", details: forged } });
		check(!document.querySelector('[data-agent-id="forged-progress"], [data-agent-id="forged-result"]'), "Rejected task metadata created a rogue subagent");
		check(element('[data-tool-call-id="guarded-task"]').dataset.status === "done", "Rejected task result changed invocation status");
		includes('[data-tool-call-id="guarded-task"] .tool-output', "Accepted owner");
	});
	run("root device partial update keeps effective arguments despite outer transport args", () => {
		toolEvidence({ eval: { showCompleteArguments: true } });
		const args = { path: "xd://eval", content: JSON.stringify({ language: "js", code: "effective input" }) };
		event({ type: "tool_execution_start", toolCallId: "partial-device", toolName: "write", args });
		event({ type: "tool_execution_update", toolCallId: "partial-device", toolName: "write", args, partialResult: { content: "Partial device result", details: { xdev: { mode: "execute", tool: "eval", args: { language: "js", code: "effective input" }, inner: { status: "running" } } } } });
		includes('[data-tool-call-id="partial-device"] .tname', "eval");
		const input = element<HTMLDetailsElement>('[data-tool-call-id="partial-device"] .tool-input'); input.open = true; input.dispatchEvent(new Event("toggle"));
		check(input.querySelector("pre")?.textContent === JSON.stringify({ language: "js", code: "effective input" }, null, 2), "Effective args were overwritten by write transport");
		const partialResult = { content: "Partial device result", details: { xdev: { mode: "execute", tool: "eval", args: { language: "js", code: "effective input" }, inner: { status: "running" } } } };
		const snapshot = { runningTools: [{ toolCallId: "partial-device", toolName: "write", args, partialResult }] };
		init([], snapshot); init([], snapshot);
		check(document.querySelector('[data-tool-call-id="partial-device"] .tool-input') === input && input.open, "Active snapshot replaced reader disclosure");
		check(!input.classList.contains("hidden"), "Effective eval opt-in must expose its arguments after reconnect");
		check(input.querySelector("pre")?.textContent === JSON.stringify({ language: "js", code: "effective input" }, null, 2), "Repeated active snapshot regressed effective arguments");
		toolEvidence();
	});
	run("tool evidence switches are independent and keyed by tool on live and cold replayed cards", () => {
		toolEvidence();
		const calls = [
			{ toolCallId: "evidence-task", toolName: "task", args: { agent: "scout", task: "Inspect the fixture" }, details: { diagnostic: "Task details" }, output: "Normal task result" },
			{ toolCallId: "evidence-lsp", toolName: "lsp", args: { action: "references", path: "src/a.ts" }, details: { action: "references", success: true }, output: "Normal LSP result" },
		];
		const messages = [{ role: "assistant", timestamp: 1, content: calls.map(call => ({ type: "toolCall", id: call.toolCallId, name: call.toolName, arguments: call.args })) },
			...calls.map(({ toolCallId, toolName, details, output }, index) => ({ role: "toolResult", timestamp: 2 + index, toolCallId, toolName, details, content: [{ type: "text", text: output }] }))];
		const visibleCard = (id: string): HTMLDetailsElement => element(`[data-tool-call-id="${id}"]`);
		function assertEvidence(settings: ToolEvidenceSettings): void {
			for (const { toolCallId, toolName, args, details, output } of calls) {
				const current = visibleCard(toolCallId);
				current.open = true;
				const { showCompleteArguments, showRawResultEvidence } = settings[toolName] ?? {};
				for (const [selector, enabled, expected] of [[".tool-input", showCompleteArguments, args], [".tool-structured", showRawResultEvidence, details]] as const) {
					const pane = current.querySelector<HTMLDetailsElement>(selector);
					check(!!pane?.checkVisibility() === (enabled === true), `${toolName} ${selector} visibility does not match its own setting`);
					if (enabled) {
						check(pane, `Missing enabled ${selector}`);
						pane.open = true;
						pane.dispatchEvent(new Event("toggle"));
						check(pane.querySelector("pre")?.textContent === JSON.stringify(expected, null, 2), `${toolName} ${selector} does not retain the complete evidence`);
					}
				}
				const normal = current.querySelector<HTMLElement>(".tool-output :is(p, pre)");
				check(normal?.checkVisibility() && normal.textContent === output, `${toolName} normal output changed with evidence settings`);
			}
		}
		for (const { toolCallId, toolName, args, details, output } of calls) {
			event({ type: "tool_execution_start", toolCallId, toolName, args });
			event({ type: "tool_execution_end", toolCallId, toolName, result: { content: [{ type: "text", text: output }], details } });
		}
		assertEvidence({});
		const live = calls.map(call => visibleCard(call.toolCallId));
		const first = { task: { showCompleteArguments: true }, lsp: { showRawResultEvidence: true } };
		const second = { task: { showRawResultEvidence: true }, lsp: { showCompleteArguments: true } };
		for (const settings of [first, second]) {
			toolEvidence(settings);
			assertEvidence(settings);
			check(calls.every((call, index) => visibleCard(call.toolCallId) === live[index]), "Changing settings replaced an existing tool card");
		}
		toolEvidence();
		currentId += "-tool-evidence-replay";
		init([], { messages });
		check(calls.every((call, index) => visibleCard(call.toolCallId) !== live[index]), "Cold replay reused the live tool cards");
		assertEvidence({});
		for (const settings of [first, second]) {
			toolEvidence(settings);
			assertEvidence(settings);
		}
		toolEvidence();
		assertEvidence({});
	});
	run("device dispatch uses the effective name and keeps raw result and outer arguments independent", () => {
		toolEvidence({ write: { showCompleteArguments: true, showRawResultEvidence: true } });
		const tool = { toolCallId: "dispatch-evidence", toolName: "write" };
		const args = { path: "xd://eval", content: "outer-request-only" };
		const inner = { output: "device inner result" };
		const effectiveArgs = { language: "js", code: "42" };
		const details = { xdev: { mode: "execute", tool: "eval", args: effectiveArgs, inner } };
		event({ type: "tool_execution_start", ...tool, args });
		event({ type: "tool_execution_end", ...tool, result: { content: "Device output", details } });
		const current = element<HTMLDetailsElement>('[data-tool-call-id="dispatch-evidence"]');
		current.open = true;
		check(!current.querySelector(".tool-dispatch:not(.hidden), .tool-input:not(.hidden), .tool-structured:not(.hidden)"), "The write transport setting incorrectly enabled eval evidence");
		for (const [showCompleteArguments, showRawResultEvidence] of [[false, true], [true, false], [true, true], [false, false]] as const) {
			toolEvidence({ eval: { showCompleteArguments, showRawResultEvidence } });
			const dispatch = current.querySelector<HTMLDetailsElement>(".tool-dispatch");
			check(!!dispatch?.checkVisibility() === (showCompleteArguments || showRawResultEvidence), "Either (and only either) opt-in exposes original device dispatch");
			check(!!current.querySelector<HTMLElement>(".tool-input")?.checkVisibility() === showCompleteArguments, "Effective arguments are controlled by the arguments setting");
			check(!!current.querySelector<HTMLElement>(".tool-structured")?.checkVisibility() === showRawResultEvidence, "Inner result details are controlled by the raw result setting");
			if (dispatch?.checkVisibility()) {
				dispatch.open = true;
				dispatch.dispatchEvent(new Event("toggle"));
				const raw = dispatch.querySelector<HTMLElement>(":scope > pre");
				const outer = dispatch.querySelector<HTMLDetailsElement>(":scope > .outer-dispatch-arguments");
				check(!!raw?.checkVisibility() === showRawResultEvidence && !!outer?.checkVisibility() === showCompleteArguments, "Original dispatch fields ignore their respective switches");
				const rawCopy = dispatch.querySelector<HTMLElement>(':scope > vscode-button[title="Copy structured evidence (JSON)"]');
				check(!!rawCopy?.checkVisibility() === showRawResultEvidence, "Original dispatch raw copy requires the raw result opt-in");
				if (showRawResultEvidence) {
					const proof = JSON.parse(raw?.textContent ?? "{}") as Record<string, unknown>;
					check(proof.toolName === "write" && JSON.stringify(proof.details) === JSON.stringify(details), "Raw dispatch lost the original transport result");
					check(JSON.stringify(proof.args) === (showCompleteArguments ? JSON.stringify(args) : undefined), "Raw dispatch must include outer arguments only when separately enabled");
				}
				if (showCompleteArguments && outer) {
					outer.open = true;
					outer.dispatchEvent(new Event("toggle"));
					check(outer.querySelector("pre")?.textContent === JSON.stringify(args, null, 2), "Complete outer dispatch arguments were changed");
				}
			}
			check(current.querySelector(".tool-output")?.textContent === "Device output", "Device content changed when configuring evidence");
		}
		toolEvidence();
	});
	run("raw eval argument evidence is never included in transcript Find", async () => {
		const needle = "987654321";
		const code = ['const value = "<example>";', 'print(value);'].join("\n");
		const write = { showCompleteArguments: true };
		const search = element<VscodeTextfield>(".find-input");
		toolEvidence({ write, eval: { showCompleteArguments: true } });
		try {
			event({ type: "tool_execution_start", toolCallId: "running-eval-evidence", toolName: "write", args: { path: "xd://eval", content: JSON.stringify({ language: "js", code, timeout: Number(needle) }) } });
			const card = element<HTMLDetailsElement>('[data-tool-call-id="running-eval-evidence"][data-status="running"]');
			window.getSelection()?.removeAllRanges();
			search.value = needle;
			document.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
			await settleFind();
			check(text(".find-status") === "No matches" && !card.querySelector("mark"), "Find indexed the opted-in raw arguments");
			card.open = true;
			const source = element<HTMLElement>('[data-tool-call-id="running-eval-evidence"] .eval-source code');
			check(source.checkVisibility() && source.textContent === code && source.querySelector(".hljs-keyword")?.textContent === "const", "Running JavaScript source was not displayed verbatim and highlighted");
			const raw = element<HTMLDetailsElement>('[data-tool-call-id="running-eval-evidence"] .tool-input');
			raw.open = true;
			raw.dispatchEvent(new Event("toggle"));
			check(card.innerText.includes(needle), "The opted-in value was not visible in the running card");

			toolEvidence({ write });
			await settleFind();
			check(card.dataset.status === "running" && !card.innerText.includes(needle), "Disabling eval evidence did not hide the value in the still-running card");
			check(source.checkVisibility(), "Disabling raw arguments hid the formatted eval source");
			check(element(".find-bar").checkVisibility() && search.value === needle, "Changing evidence should keep the active Find query open");
			check(text(".find-status") === "No matches", "Find retained the opted-out argument");
		} finally {
			document.querySelector<HTMLElement>('.find-bar:not(.hidden) [aria-label="Close find"]')?.click();
			search.value = "";
			toolEvidence();
		}
	});
	run("BTW recovered earlier follow-up preserves latest live turn DOM", () => {
		const live = { createdAt: 20, question: "Later live question", answer: "Live prefix", status: "running" };
		event({ type: "btw_record", record: { id: "recovered-topic", question: "Root", answer: "Root answer", status: "complete", followUps: [live] } });
		const row = document.querySelectorAll<HTMLElement>(".btw-turn")[1];
		const answer = row.querySelector<HTMLElement>(".btw-answer")!;
		event({ type: "btw_record", record: { id: "recovered-topic", followUps: [{ createdAt: 10, question: "Earlier recovered question", answer: "Earlier recovered answer", status: "complete" }, live] } });
		check(document.querySelectorAll(".btw-turn")[2] === row && row.querySelector(".btw-answer") === answer, "Recovered earlier turn replaced existing latest live DOM");
		event({ type: "btw_delta", recordId: "recovered-topic", delta: " suffix" });
		check(answer.querySelector("p")?.textContent === "Live prefix suffix", "Delta appended to recovered earlier turn instead of active latest");
	});
	run("answered ask tool shows question and display answer instead of the JSON echo", () => {
		const call = { toolCallId: "ask-result", toolName: "ask" };
		const question = "Which environment?";
		const answer = "West preview";
		const note = "Needs accessibility review.";
		const result = { details: { answers: [{ name: "environment", question, answer }] }, content: [
			{ type: "text", text: ["User answers:", "{", '  "environment": "preview-west"', "}", "Option notes:", `- ${note}`].join("\n") },
			{ type: "image", mimeType: "image/gif", data: "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" },
		] };
		const cardSelector = '[data-tool-call-id="ask-result"]';
		function assertAnswer(): void {
			const card = element<HTMLDetailsElement>(cardSelector);
			card.open = true;
			check(card.innerText.includes(`${question}\n${answer}`), "The card lost the prompt or display answer");
			check(!card.innerText.includes("preview-west") && !card.innerText.includes("User answers:"), "The card showed the form-data echo");
			check(card.innerText.includes(note) && card.querySelector(".tool-output img")?.checkVisibility(), "The projection hid an option note or attachment");
		}
		event({ type: "tool_execution_start", ...call, args: {} });
		event({ type: "tool_execution_end", ...call, result });
		assertAnswer();
		toolEvidence({ ask: { showCompleteArguments: false, showRawResultEvidence: true } });
		const raw = element<HTMLDetailsElement>(`${cardSelector} .tool-structured`);
		raw.open = true;
		raw.dispatchEvent(new Event("toggle"));
		check(JSON.parse(raw.querySelector("pre")!.textContent!).content[0].text === result.content[0].text, "Optional evidence lost the original form data");
		toolEvidence();
		currentId += "-ask-replay";
		init([], { messages: [
			{ role: "assistant", timestamp: 1, content: [{ type: "toolCall", id: call.toolCallId, name: call.toolName, arguments: {} }] },
			{ role: "toolResult", timestamp: 2, ...call, ...result },
		] });
		assertAnswer();
	});
	run("HTML ask card pairs the submitted display label with its prompt and keeps markup out of the header", () => {
		const call = { toolCallId: "html-ask", toolName: "ask" };
		const html = '<form><h2>Which report?</h2><fieldset><legend>Units?</legend><label><input type=radio name=u value=c>Celsius only</label><label><input type=radio name=u value=f>Fahrenheit</label></fieldset></form>';
		event({ type: "tool_execution_start", ...call, args: { html } });
		const card = element<HTMLDetailsElement>('[data-tool-call-id="html-ask"]');
		check(card.querySelector("summary .tsummary")?.textContent === "Which report?", "The collapsed header did not show the safe prompt");
		card.open = true;
		check(!card.querySelector(".question-summary-answer"), "An unanswered card guessed the user's choice");
		event({ type: "tool_execution_end", ...call, result: {
			content: [{ type: "text", text: ["User answers:", "{", '  "u": "c"', "}", "Option notes:", '- Units?: Celsius only [u="c"] — For the public report.', ""].join("\n") }],
			details: { answers: [{ name: "u", question: "Units?", answer: "Celsius only" }], notes: [{ name: "u", question: "Units?", option: "Celsius only", value: "c", text: "For the public report." }] },
		} });
		card.open = true;
		const answer = card.querySelector(".question-summary-item:has(.question-summary-answer)");
		check(answer?.querySelector(".question-summary-heading")?.textContent === "Units?" && answer.querySelector(".question-summary-answer")?.textContent === "Celsius only", "The native display answer was not paired with its prompt");
		check(Array.from(answer.querySelectorAll(".question-summary-choice"), choice => choice.textContent).join(",") === "Celsius only,Fahrenheit", "The choices were not retained alongside the answer");
		const body = card.querySelector<HTMLElement>(".tbody")!;
		check(body.innerText.split("Units?").length === 2 && !/User answers:|"u":|\[u=|<input/.test(card.innerText), "The card repeated the prompt, raw markup, or the native form echo");
		check(body.innerText.includes("For the public report."), "Removing the native echo also removed the user's option note");
		check(!body.querySelector("form, input, select, textarea"), "The card rendered answer controls instead of read-only evidence");
	});
	run("HTML ask card omits passwords and unlabeled raw values without hiding timeout or error text", () => {
		const call = { toolCallId: "private-ask", toolName: "ask" };
		const html = [
			"<form><h2>Review build settings</h2><p>Options</p>",
			'<label>Target <input name="target"></label>',
			'<label>Region <select name="region"><option label="Not shown by OMP" value="region-token">West</option></select></label>',
			'<label>Password <input type="password" name="password"></label>',
			'<input type="hidden" name="hidden" value="hidden-token">',
			'<fieldset><legend>Options</legend><label><input type="radio" name="option" value="safe">Visible option</label><input type="radio" name="option" value="raw-token"></fieldset>',
			"</form>",
		].join("");
		event({ type: "tool_execution_start", ...call, args: { html } });
		event({ type: "tool_execution_end", ...call, result: {
			content: [{ type: "text", text: ["No answer before the timeout; submitted the form's current values:", JSON.stringify({ target: "Preview build", region: "region-token", password: "password-token", hidden: "hidden-token", option: "raw-token" }, null, 2)].join("\n") }],
			details: { timedOut: true, answers: [
				{ name: "option", question: "Options", answer: "raw-token" },
				{ name: "password", question: "Password", answer: "password-token" },
				{ name: "region", question: "Region", answer: "West" },
				{ name: "target", question: "Target", answer: "Preview build" },
			] },
		} });
		const card = element<HTMLDetailsElement>('[data-tool-call-id="private-ask"]');
		card.open = true;
		check(card.innerText.includes("not a user choice"), "Automatic timeout values appeared to be user-submitted");
		check(Array.from(card.querySelectorAll(".question-summary-answer"), answer => answer.textContent).join(",") === "Preview build,West", "The summary lost a display answer or exposed a private or unlabeled value");
		check(card.querySelector<HTMLElement>(".tbody")?.innerText.split("Options").length === 2, "An intro line repeated the field prompt");
		check(!card.innerText.includes("-token") && !card.innerText.includes("submitted the form's current values:"), "The native timeout echo revealed a raw or private value");
		const failed = { ...call, toolCallId: "failed-form" };
		event({ type: "tool_execution_start", ...failed, args: { html } });
		event({ type: "tool_execution_end", ...failed, isError: true, result: { content: [{ type: "text", text: "The form could not be opened." }] } });
		const error = element<HTMLDetailsElement>('[data-tool-call-id="failed-form"]');
		error.open = true;
		check(error.innerText.includes("The form could not be opened."), "The form projection hid the original error");
	});
	run("standalone answered question shows each prompt with its matching nonsecret answer", () => {
		const message = { role: "custom", customType: "pilot-question", display: true, messageId: "question-answered", timestamp: 20,
			record: { id: "request-choice", method: "ask", title: "Review settings", status: "pending", questions: [
				{ id: "scope", question: "What should be reviewed?" }, { id: "delivery", question: "Where should the review go?" },
			] }, content: "Retained request evidence",
		};
		event({ type: "message_end", messageId: message.messageId, message });
		const terminal = { ...message, record: { ...message.record, status: "resolved", answers: [
			{ id: "delivery", selectedOptions: [], customInput: "The team <chat>" },
			{ id: "scope", selectedOptions: ["Tests", "Docs"] },
		] } };
		event({ type: "message_end", messageId: message.messageId, message: terminal });
		const history = element<HTMLDetailsElement>(".pilot-question");
		const summary = element(".pilot-question > summary");
		const scope = "What should be reviewed?\nYou: Tests\nDocs";
		const delivery = "Where should the review go?\nYou: The team <chat>";
		check(!history.open && summary.innerText.includes(scope) && summary.innerText.includes(delivery), "Collapsed card did not pair prompts and answers by question ID");
		check(!history.innerText.includes(message.content) && !summary.querySelector("chat"), "Evidence or interpreted markup leaked into the visible answer");
	});
	run("normalized question history: terminal outcomes replace pending safely without replay actions", () => {
		draft("Keep this draft");
		const message = { role: "custom", customType: "pilot-question", display: true, messageId: "question-history", timestamp: 20, record: { id: "request-secret", method: "input", title: "Access token", secret: true, status: "pending" }, content: "Extension question: Access token\nRequest: request-secret\nStatus: pending\nAnswer: [redacted]" };
		event({ type: "message_end", messageId: message.messageId, message });
		const history = element<HTMLDetailsElement>(".pilot-question"); history.open = true;
		const pane = element(".pilot-question .record-content");
		for (const status of ["resolved", "cancelled", "withdrawn", "timed-out", "failed"]) {
			const terminal = { ...message, record: { ...message.record, status, redacted: true, automatic: status === "resolved" }, content: `${status}\nAnswer: [redacted]\n${complete}\n<script>not executable</script> https://example.com /project/secret` };
			event({ type: "message_end", messageId: message.messageId, message: terminal });
			init([], { messages: [terminal] });
			check(element(".pilot-question") === history && history.open && element(".pilot-question .record-content") === pane, "Outcome update or reconnect replaced question DOM");
			check(history.dataset.status === status && pane.textContent === terminal.content, "Outcome lost full readable redacted content");
			check(!history.querySelector("vscode-button, vscode-textfield, vscode-textarea, button, input, form, a, .file-link, .ext-link, script"), "History made an extension request actionable");
		}
		check(element<VscodeTextarea>(".input").value === "Keep this draft", "Question replay mutated composer");
		check(!document.querySelector(".dialog"), "History replay opened a dialog");
		check(!posts.some(post => ["uiResponse", "prompt", "openLink", "openFile"].includes(String(post.type))), "History replay emitted an action");
	});
	run("nested thinking_level_changed: child owns supplied values and deduplicated history", () => {
		event({ type: "subagent_lifecycle", payload: { id: "ThinkingWorker", status: "started", agent: "task" } });
		const nested = { type: "subagent_event", payload: { id: "ThinkingWorker", event: { type: "thinking_level_changed", configured: "auto", thinkingLevel: "high", resolved: "medium" } } };
		event(nested); event(nested);
		const launch = '.transcript > .subagent[data-agent-id="ThinkingWorker"]';
		const owned = '.transcript > .sa-entry[data-agent-id="ThinkingWorker"]';
		const owner = element<HTMLDetailsElement>(launch); owner.open = true;
		for (const value of ["Configured: auto", "Effective: high", "Resolved: medium"]) includes(`${launch} .sa-thinking`, value);
		const change = element<HTMLDetailsElement>(`${owned} .thinking_level_changed`); change.open = true;
		for (const value of ["configured: auto", "effective: high", "resolved: medium"]) check(change.textContent?.includes(value), "Child thinking disclosure lost supplied value");
		check(document.querySelectorAll(".thinking_level_changed").length === 1, "Identical thinking deliveries duplicated history");
		includes(".thinking-btn", "medium");
		check(element(`${owned} .task-name-pill`).textContent === "Task: ThinkingWorker", "Thinking metadata polluted the task name pill");
		const high = { configured: "auto", effective: "high", resolved: "medium" };
		const low = { configured: "low", effective: "low", resolved: "low" };
		const highEntry = { id: "thinking:0", kind: "message", done: true, message: { role: "custom", customType: "thinking_level_changed", display: true, content: "configured: auto\neffective: high\nresolved: medium", details: high } };
		const lowEntry = { id: "thinking:1", kind: "message", done: true, message: { role: "custom", customType: "thinking_level_changed", display: true, content: "configured: low\neffective: low\nresolved: low", details: low } };
		const snapshot = { type: "subagent_lifecycle", payload: { id: "ThinkingWorker", status: "running", transcript: { entries: [highEntry, lowEntry], thinking: low, activity: { thinking_level_changed: { type: "thinking_level_changed", configured: "low", thinkingLevel: "low", resolved: "low" } } } } };
		init([], { subagents: [snapshot] });
		for (const value of ["Configured: low", "Effective: low", "Resolved: low"]) includes(`${launch} .sa-thinking`, value);
		check(element(`${owned} .thinking_level_changed`) === change && change.open, "New thinking change replaced prior disclosure");
		check(document.querySelectorAll(".thinking_level_changed").length === 2, "Distinct thinking change lost history");
		init([], { subagents: [{ ...snapshot, payload: { ...snapshot.payload, transcript: { entries: [highEntry], thinking: high, activity: { thinking_level_changed: nested.payload.event } } } }] });
		for (const value of ["Configured: low", "Effective: low", "Resolved: low"]) includes(`${launch} .sa-thinking`, value);
		check(document.querySelectorAll(".thinking_level_changed").length === 2 && change.open, "Stale reconnect regressed current thinking or reader history");
		includes(".thinking-btn", "medium");
	});
	run("dictation_state: draft capture status appears without agent submission", () => {
		draft("Existing draft");
		event({ type: "dictation_state", captureId: "capture-state", state: "recording" });
		includes(".footer", "Dictation: recording");
		check(element<VscodeTextarea>(".input").value === "Existing draft", "Capture state overwrote draft");
		noSubmission();
	});
	run("dictation_transcript: full preview replaces prior preview and rejects unrelated capture", () => {
		draft("Existing draft");
		event({ type: "dictation_state", captureId: "capture-preview", state: "recording" });
		event({ type: "dictation_transcript", captureId: "capture-preview", text: "old preview" });
		event({ type: "dictation_transcript", captureId: "capture-preview", text: complete });
		event({ type: "dictation_transcript", captureId: "unrelated", text: "Wrong capture" });
		check(element<VscodeTextarea>(".input").value === `Existing draft ${complete}`, "Dictation preview accumulated incorrectly or crossed capture identity");
		noSubmission();
	});
	run("dictation_end: terminal text inserted exactly once and errors preserve draft", () => {
		draft("Existing draft");
		event({ type: "dictation_state", captureId: "capture-end", state: "transcribing" });
		const ended = { type: "dictation_end", captureId: "capture-end", text: complete, error: "Capture interrupted" };
		event(ended);
		event(ended);
		const notice = { type: "notice", messageId: "dictation:capture-end:error", source: "dictation", level: "error", message: "Dictation ended: Capture interrupted" };
		event(notice);
		event(notice);
		check(element<VscodeTextarea>(".input").value === `Existing draft ${complete}`, "Terminal dictation inserted text more than once");
		includes(".notice.error", "Capture interrupted");
		check(document.querySelectorAll(".notice.error").length === 1, "Raw dictation error duplicated host-owned notice");
		check(!text(".footer").includes("Dictation:"), "Terminal dictation left capture active");
		noSubmission();
	});
	run("dictation final replaces its preview in place while preserving a later note", () => {
		draft("Draft");
		const captureId = "capture-note";
		event({ type: "dictation_state", captureId, state: "recording" });
		event({ type: "dictation_transcript", captureId, text: "hello" });
		check(element<VscodeTextarea>(".input").value === "Draft hello", "Dictation did not render its preview");
		draft("Draft hello [note]");
		const terminal = { type: "dictation_end", captureId, text: "hello world" };
		event(terminal);
		check(element<VscodeTextarea>(".input").value === "Draft hello world [note]", "Final dictation did not replace only its preview");
		event(terminal);
		check(element<VscodeTextarea>(".input").value === "Draft hello world [note]", "Duplicate terminal dictation changed the edited draft");
		noSubmission();
	});
	run("dictation final does not treat matching user prose as a removed preview", () => {
		draft("Draft hello");
		const captureId = "capture-repeated-prose";
		event({ type: "dictation_state", captureId, state: "recording" });
		event({ type: "dictation_transcript", captureId, text: "hello" });
		const input = element<VscodeTextarea>(".input");
		check(input.value === "Draft hello hello", "Dictation did not add its separate preview");
		input.focus();
		input.wrappedElement.setSelectionRange("Draft hello".length, input.value.length);
		check(document.execCommand("delete"), "Could not remove the dictated preview");
		check(element<VscodeTextarea>(".input").value === "Draft hello", "Removing the preview changed matching user prose");
		event({ type: "dictation_end", captureId, text: "hello world" });
		check(element<VscodeTextarea>(".input").value === "Draft hello", "Final dictation overwrote user prose or revived the removed preview");
		noSubmission();
	});
	run("dictation final preserves a completed context mention after its preview", () => {
		draft("Draft");
		const captureId = "capture-context";
		event({ type: "dictation_state", captureId, state: "recording" });
		event({ type: "dictation_transcript", captureId, text: "hello" });
		const input = element<VscodeTextarea>(".input");
		input.focus();
		input.wrappedElement.setSelectionRange(input.value.length, input.value.length);
		check(document.execCommand("insertText", false, " @"), "Could not start a mention after the dictation preview");
		const activeFile = [...document.querySelectorAll<HTMLElement>('#composer-completion [role="option"]')]
			.find(option => option.querySelector(".plabel")?.textContent === "@Active File");
		check(activeFile && activeFile.checkVisibility(), "Missing Active File completion after the preview");
		activeFile.click();
		check(element<VscodeTextarea>(".input").value === "Draft hello @file ", "Accepting the mention did not preserve the dictated preview");
		event({ type: "dictation_end", captureId, text: "hello world" });
		check(element<VscodeTextarea>(".input").value === "Draft hello world @file ", "Final dictation did not preserve the completed mention");
		noSubmission();
	});
	run("dictation final does not overwrite a completion that replaced its preview", () => {
		draft("Draft");
		const captureId = "capture-context-overlap";
		event({ type: "dictation_state", captureId, state: "recording" });
		event({ type: "dictation_transcript", captureId, text: "@f" });
		const input = element<VscodeTextarea>(".input");
		input.focus();
		input.wrappedElement.setSelectionRange(input.value.length, input.value.length);
		check(document.execCommand("insertText", false, "i"), "Could not extend the dictated mention to @fi");
		check(input.value === "Draft @fi", "Typing did not extend the dictated mention");
		const activeFile = [...document.querySelectorAll<HTMLElement>('#composer-completion [role="option"]')]
			.find(option => option.querySelector(".plabel")?.textContent === "@Active File");
		check(activeFile && activeFile.checkVisibility(), "Missing Active File completion for @fi");
		activeFile.click();
		check(element<VscodeTextarea>(".input").value === "Draft @file ", "Accepting the mention did not replace @fi");
		event({ type: "dictation_end", captureId, text: "hello" });
		check(element<VscodeTextarea>(".input").value === "Draft @file ", "Final dictation rewrote a completed mention that replaced its preview");
		noSubmission();
	});
	run("dictation final still updates its preview after undoing a later note", () => {
		draft("Draft");
		const captureId = "capture-undo";
		event({ type: "dictation_state", captureId, state: "recording" });
		event({ type: "dictation_transcript", captureId, text: "hello" });
		const input = element<VscodeTextarea>(".input");
		const field = input.wrappedElement;
		input.focus();
		field.setSelectionRange(input.value.length, input.value.length);
		check(document.execCommand("insertText", false, " [note]"), "Could not enter the later note");
		check(element<VscodeTextarea>(".input").value === "Draft hello [note]", "Typing the note changed the preview");
		// Scripted undo does not always dispatch beforeinput, but keyboard Undo supplies this intent.
		field.dispatchEvent(new InputEvent("beforeinput", { inputType: "historyUndo", bubbles: true, composed: true, cancelable: true }));
		check(document.execCommand("undo"), "Could not undo the note");
		check(element<VscodeTextarea>(".input").value === "Draft hello", "Undo did not remove only the note");
		event({ type: "dictation_end", captureId, text: "hello world" });
		check(element<VscodeTextarea>(".input").value === "Draft hello world", "Undo caused final dictation to lose its surviving preview");
		noSubmission();
	});
	run("dictation does not rewrite matching prose in an authoritative replacement draft", () => {
		draft("Draft");
		const captureId = "capture-host-draft";
		event({ type: "dictation_state", captureId, state: "recording" });
		event({ type: "dictation_transcript", captureId, text: "hello" });
		const replacement = "Draft hello from the editor";
		ui("set_editor_text", { id: "dictation-editor-replacement", text: replacement });
		check(element<VscodeTextarea>(".input").value === replacement, "Host editor text was not applied during capture");
		event({ type: "dictation_end", captureId, text: "hello world" });
		check(element<VscodeTextarea>(".input").value === replacement, "Final dictation rewrote a host-owned replacement");
		noSubmission();
	});

	run("btw_delta: complete answers accumulate only in matching side-question records", () => {
		for (const id of ["first", "second"]) event({ type: "btw_record", record: { id, question: id, status: "running" } });
		event({ type: "btw_delta", recordId: "first", delta: "prefix " });
		event({ type: "btw_delta", recordId: "first", delta: complete });
		event({ type: "btw_delta", recordId: "second", delta: "other answer" });
		const records = document.querySelectorAll<HTMLElement>(".side-q");
		check(records.length === 2 && records[0].textContent?.includes(`prefix ${complete}`), "Side answer was clipped or misrouted");
		check(!records[1].textContent?.includes(complete) && records[1].textContent?.includes("other answer"), "Side-question ownership crossed records");
	});
	for (const status of ["completed", "cancelled", "error"]) {
		run(`btw_record: ${status} reconciles streamed answer without duplicate cards`, () => {
			event({ type: "btw_record", record: { id: "answer", question: "Why?", status: "running" } });
			event({ type: "btw_delta", recordId: "answer", delta: complete });
			const frame = { type: "btw_record", record: { id: "answer", question: "Why?", status, answer: status === "completed" ? complete : "", error: status === "error" ? "Side question failed" : undefined } };
			event(frame);
			check(document.querySelectorAll(".side-q").length === 1, "Final BTW record duplicated card");
			includes(".side-q", complete);
			if (status === "error") includes(".side-q .msg-error", "Side question failed");
			init([frame]);
			check(document.querySelectorAll(".side-q").length === 1, "BTW reconnect duplicated card");
		});
	}

	run("extension_ui_request notify: complete severity-bearing notification reaches transcript", () => {
		ui("notify", { message: complete, notifyType: "error" });
		includes(".notice.error", complete);
	});
	run("extension_ui_request setStatus: keyed status updates replace and clear independently", () => {
		ui("setStatus", { statusKey: "first", statusText: "First status" });
		ui("setStatus", { statusKey: "second", statusText: "Second status" });
		ui("setStatus", { statusKey: "first", statusText: "Updated status" });
		check(!text(".footer").includes("First status"), "Status replacement retained old value");
		includes(".footer", "Updated status");
		ui("setStatus", { statusKey: "first", statusText: "" });
		check(!text(".footer").includes("Updated status"), "Empty status did not clear key");
		includes(".footer", "Second status");
		check(rows() === 0, "Status updates created transcript noise");
	});
	run("extension_ui_request setWidget: placement replacement clearing and literal content are honored", () => {
		ui("setWidget", { widgetKey: "widget", widgetLines: ["<b>literal widget</b>", complete], widgetPlacement: "aboveEditor" });
		const above = document.querySelectorAll<HTMLElement>(".widgets")[0];
		check(above.textContent?.includes(complete) && !above.querySelector("b"), "Widget text was clipped or interpreted as HTML");
		ui("setWidget", { widgetKey: "widget", widgetLines: ["Below editor"], widgetPlacement: "belowEditor" });
		check(above.classList.contains("hidden"), "Moving widget retained old placement");
		check(document.querySelectorAll<HTMLElement>(".widgets")[1].textContent === "Below editor", "Below-editor placement lost widget");
		ui("setWidget", { widgetKey: "widget", widgetLines: [] });
		check([...document.querySelectorAll(".widgets")].every(box => box.classList.contains("hidden")), "Empty widget did not clear surface");
	});
	run("extension_ui_request setTitle: runtime fallback updates header without replacing user title", () => {
		ui("setTitle", { title: "Runtime title <literal>" });
		includes(".header .title", "Root session");
		send({ type: "meta", meta: { ...meta, id: currentId, title: "" } });
		includes(".header .title", "Runtime title <literal>");
		check(rows() === 0, "Title update created transcript row");
	});
	run("extension_ui_request set_editor_text: request revision protects later user edits", () => {
		ui("set_editor_text", { text: complete });
		check(element<VscodeTextarea>(".input").value === complete, "Editor text was clipped");
		draft("User edited draft");
		ui("set_editor_text", { text: complete });
		check(element<VscodeTextarea>(".input").value === "User edited draft", "Duplicate editor request overwrote later draft");
		ui("set_editor_text", { id: "new-editor-request", text: "New revision" });
		check(element<VscodeTextarea>(".input").value === "New revision", "New editor revision was ignored");
		noSubmission();
	});
	run("extension_ui_request open_url: external opening requires explicit safe-link activation", () => {
		ui("open_url", { url: "https://example.com/consent", instructions: "Continue authentication" });
		includes(".notice", "Continue authentication");
		check(!posts.some(post => post.type === "openLink"), "URL opened without consent");
		element<HTMLAnchorElement>('.notice a[data-url="https://example.com/consent"]').click();
		check(posts.some(post => post.type === "openLink" && post.url === "https://example.com/consent"), "Explicit URL activation did not reach host");
		ui("open_url", { id: "unsafe-url", url: "javascript:alert(1)" });
		check(!document.querySelector('a[data-url^="javascript:"]'), "Unsafe URL became actionable");
		includes(".notice.warning", "Blocked unsafe URL");
	});
	run("runtimeEvents replay: reconnect preserves output without composer voice or link side effects", () => {
		draft("User-owned draft");
		const runtimeEvents = [
			{ type: "notice", level: "info", message: complete },
			{ type: "extension_ui_request", id: "old-editor", method: "set_editor_text", text: "Stale extension draft" },
			{ type: "extension_ui_request", id: "old-link", method: "open_url", url: "https://example.com/replay" },
			{ type: "dictation_state", captureId: "replayed-capture", state: "recording" },
			{ type: "dictation_transcript", captureId: "replayed-capture", text: "Stale dictation" },
			{ type: "dictation_end", captureId: "replayed-capture", text: "Stale dictation" },
			{ type: "live_phase", phase: "listening" },
		];
		init(runtimeEvents);
		init(runtimeEvents);
		check(element<VscodeTextarea>(".input").value === "User-owned draft", "Replay mutated user draft");
		check(element(".voicebar").classList.contains("hidden"), "Replay restarted voice mode");
		check(!text(".footer").includes("Dictation:"), "Replay restarted dictation");
		check(document.querySelectorAll(".notice.info").length === 1, "Reconnect duplicated retained output");
		includes(".notice.info", complete);
		check(!posts.some(post => post.type === "openLink" || post.type === "prompt"), "Replay triggered external side effects");
	});
	run("runtimeEvents reset: retained history renders completely and conversation boundaries isolate output", () => {
		const runtimeEvents = [
			{ type: "notice", level: "info", message: complete, source: "history" },
			{ type: "command_output", text: `Command ${complete}` },
		];
		send({ type: "reset", conversationId: currentId, messages: [], subagents: [], state: baseState, changes: [], diffGeneration: 0, inlineDiffSources: [], inflight: null, runningTools: [], presentation: { statuses: {}, widgets: {} }, runtimeEvents });
		includes(".notice.info", complete);
		includes(".command-output", `Command ${complete}`);
		send({ type: "reset", conversationId: currentId, messages: [], subagents: [], state: baseState, changes: [], diffGeneration: 0, inlineDiffSources: [], inflight: null, runningTools: [], presentation: { statuses: {}, widgets: {} }, runtimeEvents });
		check(document.querySelectorAll(".notice.info").length === 1 && document.querySelectorAll(".command-output").length === 1, "Reset replay duplicated retained output");
		currentId = `${currentId}-other-conversation`;
		init();
		check(!document.querySelector(".notice, .command-output"), "New conversation inherited old operational output");
	});
	run("disabled send cannot submit a retained draft while disconnected or stopped", async () => {
		draft("Keep this draft");
		const buttons = [element<VscodeButton>(".send"), element<VscodeButton>(".send-options")];
		send({ type: "meta", meta: { ...meta, id: currentId, status: "idle", permissionMode: "auto", permissionState: { status: "ready" } } });
		await updated();
		check(buttons.every(button => !button.disabled), "Connected ready session cannot send a draft or choose its delivery");
		for (const unavailable of ["disconnected", "stopped"] as const) {
			if (unavailable === "disconnected") send({ type: "connection", connected: false });
			else send({ type: "meta", meta: { ...meta, id: currentId, status: "stopped" } });
			await updated();
			for (const button of buttons) {
				check(button.checkVisibility() && button.disabled, `${unavailable} did not retain disabled Send controls`);
				button.click();
				button.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
			}
			check(!element(".busy-send-chooser").checkVisibility(), `${unavailable} allowed opening Send options`);
			noSubmission();
			check(element<VscodeTextarea>(".input").value === "Keep this draft", `${unavailable} activation discarded the draft`);
			send({ type: "connection", connected: true });
		}
	});
	run("state refresh retains focused composer draft and selection", async () => {
		draft("prefix selected suffix");
		const input = element<VscodeTextarea>(".input");
		await input.updateComplete;
		input.focus();
		input.wrappedElement.setSelectionRange(7, 15, "backward");
		send({ type: "state", state: { ...baseState, thinkingLevel: "high" } });
		send({ type: "meta", meta: { ...meta, id: currentId, title: "Updated title" } });
		await updated();
		check(element(".input") === input && document.activeElement === input && input.shadowRoot?.activeElement === input.wrappedElement, "Refresh replaced or unfocused the editable draft");
		check(input.value === "prefix selected suffix", "Refresh mutated the draft");
		check(input.wrappedElement.selectionStart === 7 && input.wrappedElement.selectionEnd === 15 && input.wrappedElement.selectionDirection === "backward", "Refresh lost draft selection");
		noSubmission();
	});
	function busy(defaultDelivery: "steer" | "followUp" = "steer"): void {
		send({ type: "meta", meta: { ...meta, id: currentId, status: "working", permissionMode: "auto", permissionState: { status: "ready" } } });
		send({ type: "composerContext", context: { sessionId: currentId, generation: caseNumber } });
		send({ type: "chatConfig", toolCardsCollapsed: false, sendWhileBusy: defaultDelivery, settingDefaults: {} });
		send({ type: "state", state: { ...baseState, isStreaming: true } });
	}
	const screenReaderOnly = ".sr-only, .visually-hidden";
	const politeRegions = () => [...document.querySelectorAll('[aria-live="polite"], [role="status"]:not([aria-live])')];
	function visibleDeliveryText(message: string): boolean {
		const walker = document.createTreeWalker(element("#app"), NodeFilter.SHOW_TEXT);
		for (let node = walker.nextNode(); node; node = walker.nextNode()) {
			const parent = node.parentElement;
			if (node.textContent?.includes(message) && parent?.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && !parent.closest(screenReaderOnly)) return true;
		}
		return false;
	}
	function assertDeliveryReceipt(mounted: Element[], message: string): void {
		const matches = politeRegions().filter(region => region.textContent?.includes(message));
		const region = matches[0];
		check(matches.length === 1 && mounted.includes(region) && region.textContent?.trim() === message,
			`Expected exactly one acknowledgement in a pre-existing polite live region: ${message}`);
		const hidden = region.closest(screenReaderOnly) ?? [...region.querySelectorAll(screenReaderOnly)].find(node => node.textContent?.includes(message));
		check(hidden?.checkVisibility({ visibilityProperty: true }) && !hidden.closest('[aria-hidden="true"], [inert]'),
			`Acknowledgement is not available as screen-reader-only text: ${message}`);
		check(!visibleDeliveryText("Sending…") && !visibleDeliveryText(message), `Accepted delivery left visible feedback: ${message}`);
	}
	run("successive identical messages stay pending through runtime activity and announce only matching acknowledgements", async () => {
		send({ type: "meta", meta: { ...meta, id: currentId, permissionState: { status: "ready" } } });
		const mounted = politeRegions();
		const message = "Repeat this message";
		const receipt = "Message sent.";
		const input = element<VscodeTextarea>(".input");
		const button = element<VscodeButton>(".send");
		let previousId: number | undefined;
		for (const attempt of [1, 2]) {
			draft(message);
			check(button.getAttribute("aria-label") === "Send immediately", "Idle primary Send advertised the wrong destination");
			await submitDraft();
			check(!element(".busy-send-chooser").checkVisibility(), "Idle primary Send opened the chooser");
			const prompts = posts.filter(post => post.type === "prompt");
			const prompt = prompts.at(-1);
			check(prompts.length === attempt && prompt?.text === message && prompt.delivery === undefined && typeof prompt.requestId === "number" && prompt.requestId !== previousId,
				"Each ordinary send must have its own admission request");
			check(visibleDeliveryText("Sending…"), "Send did not show visible progress");
			event({ type: "agent_start" });
			check(document.querySelector(activityRow), "The browser did not process agent_start");
			check(visibleDeliveryText("Sending…"), "Runtime activity cleared pending progress before the acknowledgement");
			if (previousId !== undefined) {
				send({ type: "promptResult", requestId: previousId, accepted: true });
				send({ type: "promptResult", requestId: previousId, accepted: false, message: "Obsolete rejection" });
				check(!visibleDeliveryText("Obsolete rejection"), "A stale rejection appeared during the current send");
			}
			input.wrappedElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, composed: true, cancelable: true }));
			await updated();
			check(button.disabled && posts.filter(post => post.type === "prompt").length === attempt, "Pending admission allowed a duplicate send");
			check(input.value === message && visibleDeliveryText("Sending…"), "Runtime activity or a stale result replaced pending progress or lost the draft");
			check(!politeRegions().some(region => region.textContent?.includes(receipt)), "An unacknowledged send announced success");
			send({ type: "promptResult", requestId: prompt.requestId, accepted: true });
			check(element<VscodeTextarea>(".input").value === "", "Matching acknowledgement did not clear the unchanged draft");
			assertDeliveryReceipt(mounted, receipt);
			previousId = prompt.requestId;
			event({ type: "agent_end", isTerminal: true });
		}
	});
	run("busy delivery settings do not submit and Escape discards only the one-off action", async () => {
		busy("followUp");
		draft("Unsent question");
		const input = element<VscodeTextarea>(".input");
		await updated();
		input.focus(); input.wrappedElement.setSelectionRange(2, 8);
		const trigger = element<VscodeButton>(".send-options");
		trigger.focus();
		await browserStep("keyboard-enter");
		await updated();
		const chooser = element("#busy-send-chooser");
		check(chooser.checkVisibility() && trigger.getAttribute("aria-expanded") === "true", "Delivery chooser did not open");
		check(document.activeElement === chooser.querySelector('[data-delivery="followUp"]:checked'), "Opening the working chooser did not focus the selected radio");
		noSubmission();
		const settings = element<VscodeButton>(".delivery-settings", chooser);
		check(settings.checkVisibility() && !settings.disabled, "Delivery settings were unavailable while working");
		settings.click();
		check(posts.filter(post => post.type === "deliverySettings").length === 1, "Delivery settings did not reach the host exactly once");
		noSubmission();
		check(input.value === "Unsent question" && input.wrappedElement.selectionStart === 2 && input.wrappedElement.selectionEnd === 8, "Opening chooser or settings changed the draft selection");
		const queue = queueDraftRadio(chooser);
		queue.focus();
		queue.click();
		check(queue.checked && text(".busy-send-hint") === "Enter: Queue new task", "Setup did not select the working one-off action");
		await browserStep("keyboard-escape");
		check(!chooser.checkVisibility() && trigger.getAttribute("aria-expanded") === "false", "Escape did not close delivery chooser");
		check(document.activeElement === trigger, "Escape did not return focus to Send options");
		check(input.value === "Unsent question" && input.wrappedElement.selectionStart === 2 && input.wrappedElement.selectionEnd === 8, "Escape cleared the draft or moved the caret");
		check(element(".send").getAttribute("aria-label") === "Queue follow-up", "Escape left the one-off action selected");
		trigger.click();
		check(!queueDraftRadio(chooser).checked && document.activeElement === chooser.querySelector('[data-delivery="followUp"]:checked'),
			"Reopening after Escape did not restore the working preference and its focus");
		check(!posts.some(post => post.type === "abort"), "Closing delivery chooser interrupted the agent");
		noSubmission();
	});
	for (const chooserOwnedFocus of [true, false]) {
		run(`delivery invalidation ${chooserOwnedFocus ? "restores composer typing at the caret" : "does not steal focus"}`, async () => {
			busy(); draft("Draft tail");
			const input = element<VscodeTextarea>(".input");
			input.focus();
			input.wrappedElement.setSelectionRange(6, 6);
			await element<VscodeButton>(".send-options").updateComplete;
			element<VscodeButton>(".send-options").click();
			const chooser = element("#busy-send-chooser");
			check(chooser.checkVisibility() && chooser.contains(document.activeElement), "Opening the chooser did not focus a delivery option");
			const outside = element<HTMLButtonElement>('button[aria-label="Follow output"]');
			if (!chooserOwnedFocus) {
				outside.focus();
				check(document.activeElement === outside && chooser.checkVisibility(), "External focus did not leave the chooser open");
			}
			// A connection loss invalidates admission before the connection update arrives.
			send({ type: "composerContext", context: { sessionId: currentId, generation: caseNumber + 1 } });
			send({ type: "connection", connected: false });
			await updated();
			check(!chooser.checkVisibility() && input.value === "Draft tail", "Invalidating the chooser left it open or changed the draft");
			if (chooserOwnedFocus) {
				check(input.shadowRoot?.activeElement === input.wrappedElement, "Invalidation did not return focus to the composer textarea");
				check(input.wrappedElement.selectionStart === 6 && input.wrappedElement.selectionEnd === 6, "Invalidation moved the caret");
				check(document.execCommand("insertText", false, "new "), "Typing into the refocused composer failed");
				check(element<VscodeTextarea>(".input").value === "Draft new tail", "Typing did not resume at the saved caret");
			} else check(document.activeElement === outside, "Invalidation stole external focus");
			noSubmission();
			check(!posts.some(post => post.type === "abort"), "Invalidation interrupted current work");
		});
	}
	for (const [delivery, expectedDestination, receipt] of [
		["steer", "Steer current turn", "Steering sent to the current turn."],
		["followUp", "Queue follow-up", "Follow-up queued."],
		["interrupt", "Interrupt and send", "Message sent."],
	] as const) {
		run(`busy ${delivery} radio selects without sending; Send and Enter retain its session choice`, async () => {
			busy("followUp");
			draft(`Selected ${delivery}`);
			const input = element<VscodeTextarea>(".input");
			await updated();
			input.wrappedElement.setSelectionRange(2, 8);
			element<VscodeButton>(".send-options").click();
			await updated();
			const radio = element<HTMLInputElement>(`[data-delivery="${delivery}"]`);
			check(radio.type === "radio" && radio.checkVisibility(), "Delivery choice is not a visible radio input");
			radio.click();
			noSubmission();
			check(input.value === `Selected ${delivery}` && input.wrappedElement.selectionStart === 2 && input.wrappedElement.selectionEnd === 8, "Selecting delivery changed draft or caret selection");
			check(element<HTMLInputElement>(`fieldset.busy-send-options input[type="radio"][data-delivery="${delivery}"]`).checked
				&& document.querySelectorAll("fieldset.busy-send-options input[type=radio]:checked").length === 1, "Selected delivery is not exclusively checked");
			const mounted = politeRegions();
			const action = sendChooserAction();
			check(action.checkVisibility() && !action.disabled && action.textContent === expectedDestination, "The footer did not identify the selected delivery");
			check(element(".send").getAttribute("aria-label") === expectedDestination, "Primary Send did not identify the selected delivery");
			await submitDraft();
			const prompts = posts.filter(post => post.type === "prompt");
			check(prompts.length === 1 && prompts[0].delivery === delivery && prompts[0].text === `Selected ${delivery}`, "Send did not post exactly the selected action and complete draft");
			check(!element(".busy-send-chooser").checkVisibility() && input.shadowRoot?.activeElement === input.wrappedElement, "Submitting the selected action did not close the chooser and refocus the composer");
			check(input.value === `Selected ${delivery}`, "Unacknowledged delivery discarded draft");
			check(visibleDeliveryText("Sending…"), `Pending ${delivery} did not show visible progress`);
			const queued = delivery === "steer" || delivery === "followUp";
			if (queued) {
				const message = `Selected ${delivery}`;
				event({ type: "queue_update", steering: delivery === "steer" ? [message] : [], followUp: delivery === "followUp" ? [message] : [], liveSteered: 0 });
				const chip = element(".queue .qchip");
				check(chip.checkVisibility() && chip.textContent?.includes(message), `The reported ${delivery} chip was not visible while admission was pending`);
				check(visibleDeliveryText("Sending…"), "A queue update prematurely settled prompt admission");
				check(!politeRegions().some(region => region.textContent?.includes(receipt)), "A queue update announced success before acknowledgement");
			}
			send({ type: "promptResult", requestId: prompts[0].requestId, accepted: true });
			await updated();
			check(element<VscodeTextarea>(".input").value === "", "Accepted unchanged delivery did not clear draft");
			assertDeliveryReceipt(mounted, receipt);
			if (queued) {
				const chip = element(".queue .qchip");
				check(chip.checkVisibility() && chip.textContent?.includes(`Selected ${delivery}`), `${delivery} acknowledgement removed the visible queue chip`);
			}
			send({ type: "chatConfig", toolCardsCollapsed: false, sendWhileBusy: "steer", settingDefaults: {} });
			draft("Sticky Enter delivery");
			input.wrappedElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, composed: true, cancelable: true }));
			const next = posts.filter(post => post.type === "prompt");
			check(next.length === 2 && next[1].text === "Sticky Enter delivery" && next[1].delivery === delivery, "Enter did not retain selected session delivery across admission and configuration changes");
			send({ type: "promptResult", requestId: next[1].requestId, accepted: true });
		});
	}
	const taskScreenshot = { name: "screenshot.png", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a+V0AAAAASUVORK5CYII=" };
	const taskScreenshotUrl = `data:${taskScreenshot.mimeType};base64,${taskScreenshot.data}`;
	const taskFile = { name: "context.txt", path: "/project/context.txt", mimeType: "text/plain" };
	const screenshotSelector = ".attachments .att-image img";
	const taskFileSelector = ".attachments .att-file";
	function checkTaskFiles(prompt: Record<string, unknown>, expected: readonly FileAttachment[]): void {
		const { files } = prompt;
		check(Array.isArray(files) && files.length === expected.length && expected.every((file, i) => {
			const actual = files[i];
			return actual?.name === file.name && actual.mimeType === file.mimeType && actual.path === file.path && actual.data === file.data && actual.size === file.size;
		}), "Queued prompt lost or changed its file attachments");
	}
	function checkTaskScreenshot(prompt: Record<string, unknown>, files: readonly FileAttachment[] = []): void {
		const { images } = prompt;
		check(Array.isArray(images) && images.length === 1 && images[0]?.name === taskScreenshot.name && images[0].mimeType === taskScreenshot.mimeType && images[0].data === taskScreenshot.data,
			"Queued prompt lost or changed the screenshot");
		checkTaskFiles(prompt, files);
	}
	function checkTaskAttachmentIds(prompt: Record<string, unknown>, count: number): void {
		const attachments = posts.findLast(post => post.type === "saveDraftAttachments")?.attachments as DraftAttachments | undefined;
		check(attachments?.ids.length === count && JSON.stringify(prompt.attachmentIds) === JSON.stringify(attachments.ids),
			"Queue submission did not identify all staged attachments in order");
	}
	function checkRetainedTaskDraft(message: string, screenshotUrl: string, reason: string): void {
		check(element<VscodeTextarea>(".input").value === message && element<HTMLImageElement>(screenshotSelector).src === screenshotUrl && text(taskFileSelector).includes(taskFile.name), reason);
	}
	async function stageTaskScreenshot(ingress: "paste" | "drop", file?: File): Promise<void> {
		const transfer = new DataTransfer();
		const bytes = Uint8Array.from(atob(taskScreenshot.data), byte => byte.charCodeAt(0));
		transfer.items.add(new File([bytes], taskScreenshot.name, { type: taskScreenshot.mimeType }));
		if (file) transfer.items.add(file);
		const { promise: staged, resolve } = Promise.withResolvers<void>();
		const observer = new MutationObserver(() => { if (document.querySelector(screenshotSelector)) resolve(); });
		observer.observe(element(".attachments"), { childList: true });
		try {
			const options = { bubbles: true, composed: true, cancelable: true };
			if (ingress === "drop") element(".transcript").dispatchEvent(new DragEvent("drop", { ...options, dataTransfer: transfer }));
			else element<VscodeTextarea>(".input").wrappedElement.dispatchEvent(new ClipboardEvent("paste", { ...options, clipboardData: transfer }));
			await staged;
		} finally { observer.disconnect(); }
	}
	async function stageLargeTaskScreenshot(): Promise<string> {
		const canvas = document.createElement("canvas");
		canvas.width = canvas.height = 800;
		const pixels = new ImageData(canvas.width, canvas.height);
		let random = 0x12345678;
		for (let index = 0; index < pixels.data.length; index += 4) {
			random ^= random << 13; random ^= random >>> 17; random ^= random << 5;
			pixels.data[index] = random & 255;
			pixels.data[index + 1] = (random >>> 8) & 255;
			pixels.data[index + 2] = (random >>> 16) & 255;
			pixels.data[index + 3] = 255;
		}
		canvas.getContext("2d")!.putImageData(pixels, 0, 0);
		const { promise: encoded, resolve, reject } = Promise.withResolvers<Blob>();
		canvas.toBlob(value => value ? resolve(value) : reject(new Error("Canvas could not encode the screenshot")), "image/png");
		const blob = await encoded;
		check(blob.size > 700 * 1024, "Generated screenshot did not exceed the task-fit threshold");
		const transfer = new DataTransfer();
		transfer.items.add(new File([blob], "large-screenshot.png", { type: "image/png" }));
		const { promise: staged, resolve: resolveStaged } = Promise.withResolvers<void>();
		const observer = new MutationObserver(() => { if (element(".attachments").querySelector(".att-image img")) resolveStaged(); });
		observer.observe(element(".attachments"), { childList: true });
		try {
			element<VscodeTextarea>(".input").wrappedElement.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, composed: true, cancelable: true, clipboardData: transfer }));
			await staged;
		} finally { observer.disconnect(); }
		return element<HTMLImageElement>(screenshotSelector).src;
	}
	run("Queue new task fits a large pasted PNG alongside a small image and a file without changing the draft", async () => {
		const message = "Inspect the large screenshot";
		init([], { meta: { ...meta, id: currentId, permissionMode: "ask", permissionState: { status: "ready", revision: 1 } }, draft: { id: "large-image-draft", text: message } });
		const source = await stageLargeTaskScreenshot();
		send({ type: "attachFiles", images: [taskScreenshot], files: [taskFile] });
		await updated();
		const originalAttachment = posts.find(post => post.type === "saveDraftAttachments")?.attachments as DraftAttachments | undefined;
		const originalId = originalAttachment?.ids[0];
		check(originalId && originalAttachment.images[0]?.mimeType === "image/png", "Large screenshot did not retain its original draft attachment ID and PNG data");
		const input = element<VscodeTextarea>(".input");
		element<VscodeButton>(".send-options").click();
		const { queue, action } = idleSendControls();
		await action.updateComplete;
		queue.click();
		noSubmission();
		const posted = waitForPromptCount(1);
		action.click();
		const primary = element<VscodeButton>(".send");
		check(primary.disabled, "Primary Send stayed enabled while preparing the queued images");
		primary.click();
		input.wrappedElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, composed: true, cancelable: true }));
		noSubmission();
		await posted;
		const [prompt, duplicate] = posts.filter(post => post.type === "prompt");
		check(!duplicate && prompt?.text === `/queue ${message}` && !("delivery" in prompt), "Image fitting allowed a duplicate or bypassed Queue new task");
		const images = prompt.images;
		check(Array.isArray(images) && images.length === 2 && images[0].mimeType === "image/webp" && images[0].data.length < originalAttachment.images[0].data.length
			&& images[1].data === taskScreenshot.data && images[1].mimeType === taskScreenshot.mimeType && JSON.stringify(prompt).length < 1024 * 1024,
			"Large PNG did not fit alongside the unchanged smaller screenshot in its original order");
		checkTaskFiles(prompt, [taskFile]);
		checkTaskAttachmentIds(prompt, 3);
		check(Array.isArray(prompt.attachmentIds) && prompt.attachmentIds[0] === originalId && prompt.draftId === "large-image-draft",
			"Fitted prompt did not preserve the original draft and screenshot identity");
		checkRetainedTaskDraft(message, source, "Fitting or pending admission changed the original draft");
		send({ type: "promptResult", requestId: prompt.requestId, accepted: false, message: "Queue storage unavailable" });
		checkRetainedTaskDraft(message, source, "Queue rejection discarded a draft attachment or text");
	}, false);
	run("working Queue new task confirms a dropped image and file without text using radio Enter", async () => {
		init([], { draft: null });
		busy("followUp");
		const contents = ["Background context."].join("\n");
		const file = new File([contents], "dropped.txt", { type: "text/plain" });
		await stageTaskScreenshot("drop", file);
		await updated();
		element<VscodeButton>(".send-options").click();
		const queue = queueDraftRadio();
		check(queue.checkVisibility() && !queue.disabled, "The dropped attachments did not enable Queue new task");
		queue.focus();
		queue.click();
		noSubmission();
		await browserStep("keyboard-enter");
		const [prompt, duplicate] = posts.filter(post => post.type === "prompt");
		check(!duplicate && prompt?.text === "/queue " && !("delivery" in prompt), "Radio Enter did not queue the attachment-only draft exactly once");
		checkTaskScreenshot(prompt, [{ name: file.name, mimeType: file.type, size: contents.length, data: btoa(contents) }]);
		checkTaskAttachmentIds(prompt, 2);
		check(element<HTMLImageElement>(screenshotSelector).src === taskScreenshotUrl && text(taskFileSelector).includes(file.name), "Pending delivery cleared an attachment");
		send({ type: "promptResult", requestId: prompt.requestId, accepted: true });
		check(!document.querySelector(screenshotSelector) && !document.querySelector(taskFileSelector), "Matching acknowledgement did not clear both attachments");
		includes(".busy-send-hint", "Queue follow-up");
	}, false);
	run("Alt+Enter queues mixed attachments without using the selected busy delivery", async () => {
		init([], { draft: null });
		busy("followUp");
		send({ type: "attachFiles", images: [taskScreenshot], files: [taskFile] });
		await updated();
		const input = element<VscodeTextarea>(".input");
		input.wrappedElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", altKey: true, bubbles: true, composed: true, cancelable: true }));
		const [prompt, duplicate] = posts.filter(post => post.type === "prompt");
		check(!duplicate && prompt?.text === "/queue " && !("delivery" in prompt), "Alt+Enter did not queue the mixed draft exactly once");
		checkTaskScreenshot(prompt, [taskFile]);
		checkTaskAttachmentIds(prompt, 2);
		send({ type: "promptResult", requestId: prompt.requestId, accepted: true });
		check(!document.querySelector(screenshotSelector) && !document.querySelector(taskFileSelector), "Matching acknowledgement did not clear both attachments");
		includes(".busy-send-hint", "Queue follow-up");
	}, false);
	run("empty draft allows delivery selection and session switches restore independent choices", async () => {
		busy("followUp"); draft("");
		const primary = element<VscodeButton>(".send");
		const trigger = element<VscodeButton>(".send-options");
		await updated();
		check(primary.checkVisibility() && primary.disabled, "Empty draft did not disable primary Send");
		primary.click();
		check(!element(".busy-send-chooser").checkVisibility(), "Activating disabled primary Send opened options");
		noSubmission();
		check(trigger.checkVisibility() && !trigger.disabled, "Empty draft disabled Send options");
		trigger.click();
		await updated();
		const radios = [...document.querySelectorAll<HTMLInputElement>('fieldset.busy-send-options input[type="radio"][data-delivery]')];
		const action = sendChooserAction();
		check(radios.length === 3 && radios.every(radio => radio.checkVisibility() && !radio.disabled), "Empty draft blocked choosing a working delivery");
		const queue = queueDraftRadio();
		check(queue.checkVisibility() && queue.disabled, "Empty draft did not disable Queue new task");
		check(action.checkVisibility() && action.disabled, "Empty draft did not disable confirmation");
		check(element<HTMLInputElement>('[data-delivery="followUp"]').checked, "Initial delivery ignored configured default");
		const interrupt = element<HTMLInputElement>('[data-delivery="interrupt"]');
		interrupt.click();
		interrupt.focus();
		await browserStep("keyboard-enter");
		action.click();
		check(interrupt.checked, "Blocked confirmation cleared the selected delivery");
		noSubmission();
		includes(".busy-send-hint", "Interrupt and send");
		check(trigger.title.includes("Interrupt and send"), "Send tooltip omitted selected interruption action");
		const firstSession = currentId;
		currentId = `${firstSession}-other`; init(); busy("steer");
		await trigger.updateComplete;
		trigger.click();
		check(element<HTMLInputElement>('[data-delivery="steer"]').checked, "Another session inherited the previous selection");
		element<HTMLInputElement>('[data-delivery="followUp"]').click();
		const otherDraft = "One-off draft in the other session";
		draft(otherDraft);
		queueDraftRadio().click();
		check(text(".busy-send-hint") === "Enter: Queue new task", "Setup did not select the other session's one-off action");
		noSubmission();
		currentId = firstSession; init(); busy("steer");
		includes(".busy-send-hint", "Interrupt and send");
		await trigger.updateComplete;
		trigger.click();
		check(element<HTMLInputElement>('[data-delivery="interrupt"]').checked, "Returning session lost selected radio");
		send({ type: "composerContext", context: { sessionId: currentId, generation: caseNumber + 1 } });
		includes(".busy-send-hint", "Interrupt and send");
		currentId = `${firstSession}-other`; init(); busy("steer");
		includes(".busy-send-hint", "Queue follow-up");
		check(element<VscodeTextarea>(".input").value === otherDraft, "Returning to the other session lost its draft");
		noSubmission();
		await submitDraft();
		const [prompt, duplicate] = posts.filter(post => post.type === "prompt");
		check(!duplicate && prompt?.text === otherDraft && prompt.delivery === "followUp"
			&& JSON.stringify(prompt.context) === JSON.stringify({ sessionId: currentId, generation: caseNumber }), "Restored selection sent the wrong draft, action, or session context");
		send({ type: "promptResult", requestId: prompt.requestId, accepted: true });
	});
	for (const [savedAction, restoredText, expectedDelivery, label] of [
		["interrupt", "", "interrupt", "Interrupt and send"],
		["task", "  Keep this saved draft\n", "followUp", "Queue follow-up"],
	] as const) {
		run(`saved ${savedAction} preference restores ${label} without losing or submitting the draft`, () => freshComposer(async ({ doc, input, chatPosts, sendToChat, start, typeText }) => {
			start({ state: { ...baseState, isStreaming: true } });
			sendToChat({ type: "chatConfig", sendWhileBusy: "followUp", toolCardsCollapsed: true, settingDefaults: {} });
			const trigger = element<VscodeButton>(".send-options", doc);
			await trigger.updateComplete;
			trigger.click();
			const chooser = element(".busy-send-chooser", doc);
			const selected = element<HTMLInputElement>(`[data-delivery="${expectedDelivery}"]:checked`, chooser);
			check(selected.checkVisibility() && doc.activeElement === selected && selected.labels?.[0]?.textContent?.trim() === label
				&& chooser.querySelectorAll('input[type="radio"]:checked').length === 1, "Restore did not focus the expected delivery as the sole checked choice");
			check(input.value === restoredText && !chatPosts.some(post => post.type === "prompt" || post.type === "abort"), "Restoration changed or submitted the saved draft");
			const message = restoredText || "Type into the restored composer";
			if (!restoredText) typeText(message);
			await submitDraft(doc);
			const [prompt, duplicate] = chatPosts.filter(post => post.type === "prompt");
			check(!duplicate && prompt?.text === message.trim() && prompt.delivery === expectedDelivery && !chatPosts.some(post => post.type === "abort"),
				"Explicit Send did not use the restored delivery for exactly one prompt");
			sendToChat({ type: "promptResult", requestId: prompt.requestId, accepted: true });
		}, { sessionId: currentId, composerDrafts: { [currentId]: { text: restoredText, selectedBusySendAction: savedAction } } }), false);
	}
	run("selected busy action does not replace idle Send or Enter and returns when work resumes", async () => {
		busy();
		await element<VscodeButton>(".send-options").updateComplete;
		element<VscodeButton>(".send-options").click();
		element<HTMLInputElement>('[data-delivery="interrupt"]').click();
		send({ type: "meta", meta: { ...meta, id: currentId, status: "idle", permissionState: { status: "ready" } } });
		send({ type: "state", state: baseState });
		draft("Idle message");
		await submitDraft();
		const prompt = posts.find(post => post.type === "prompt");
		check(prompt?.text === "Idle message" && prompt.delivery === undefined, "Idle Send attempted busy delivery");
		send({ type: "promptResult", requestId: prompt.requestId, accepted: true });
		draft("Idle Enter message");
		element<VscodeTextarea>(".input").wrappedElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, composed: true, cancelable: true }));
		const enter = posts.filter(post => post.type === "prompt").at(-1);
		check(enter?.text === "Idle Enter message" && enter.delivery === undefined, "Idle Enter attempted busy delivery");
		send({ type: "promptResult", requestId: enter.requestId, accepted: true });
		busy("followUp");
		includes(".busy-send-hint", "Interrupt and send");
	});
	for (const command of ["/queue Task title", "/task Task title", "/tasks", "/snippet:test", "!pwd", "$pwd"]) {
		run(`selected busy action preserves command parser for ${command}`, async () => {
			busy();
			await element<VscodeButton>(".send-options").updateComplete;
			element<VscodeButton>(".send-options").click();
			element<HTMLInputElement>('[data-delivery="interrupt"]').click();
			draft(command);
			await submitDraft();
			const prompt = posts.find(post => post.type === "prompt");
			check(prompt?.text === command && prompt.delivery === undefined, "Selected action replaced command parsing");
			send({ type: "promptResult", requestId: prompt.requestId, accepted: false, message: "Command rejected" });
			check(element<VscodeTextarea>(".input").value === command && posts.filter(post => post.type === "prompt").length === 1, "Rejected command lost draft or retried another action");
		});
	}
	for (const [shape, message] of [
		["slash command", ["  /p:review @file and the screenshot", ...Array.from({ length: 64 }, (_, index) => `Preserve review item ${index + 1}.`), ""].join("\n")],
		["snippet command", "/snippet:test"],
		["shell command", "!pwd"],
		["dollar command", "$HOME/project"],
	] as const) {
		run(`Queue new task keeps a ${shape} and its attachments out of the active turn`, async () => {
			init([], { draft: null });
			busy("followUp");
			draft(message);
			send({ type: "attachFiles", images: [taskScreenshot], files: [taskFile] });
			await updated();
			element<VscodeButton>(".send-options").click();
			queueDraftRadio().click();
			const action = sendChooserAction();
			check(action.textContent === "Queue task" && element(".send").getAttribute("aria-label") === "Queue new task"
				&& text(".busy-send-hint") === "Enter: Queue new task", "A command-like draft bypassed the one-shot task destination");
			noSubmission();
			action.click();
			const [queued, duplicate] = posts.filter(post => post.type === "prompt");
			check(!duplicate && queued?.text === `/queue ${message.trim()}` && !("delivery" in queued) && !posts.some(post => post.type === "abort"),
				"Queue new task did not send the complete command-like draft exactly once outside the active turn");
			checkTaskScreenshot(queued, [taskFile]);
			checkTaskAttachmentIds(queued, 2);
			send({ type: "promptResult", requestId: queued.requestId, accepted: true });
			check(!element<VscodeTextarea>(".input").value && !document.querySelector(screenshotSelector) && !document.querySelector(taskFileSelector), "Task admission left submitted content in the composer");
		}, false);
	}
	run("busy slash command and ordinary message advertise the action they actually send", async () => {
		busy();
		const button = element<VscodeButton>(".send-options");
		await button.updateComplete;
		button.click();
		element<HTMLInputElement>('[data-delivery="interrupt"]').click();
		for (const [message, label, delivery] of [["/tasks", "Send command", undefined], ["Ordinary request", "Interrupt and send", "interrupt"]] as const) {
			draft(message);
			await updated();
			const hint = element(".busy-send-hint");
			check(hint.checkVisibility() && hint.textContent === `Enter: ${label}`, "Visible delivery hint advertised the wrong action");
			check(button.title.includes(`${label} (Enter)`) && button.getAttribute("aria-label") === "Send options", "Send options lost its stable name or destination tooltip");
			check(element(".send").getAttribute("aria-label") === label, "Primary Send advertised the wrong action");
			if (button.getAttribute("aria-expanded") !== "true") button.click();
			const action = sendChooserAction();
			check(element<HTMLInputElement>('[data-delivery="interrupt"]').checked, "A command changed the working preference");
			check(action.checkVisibility() && !action.disabled && action.textContent === label, "The visible draft action advertised the wrong destination");
			const disclosure = element<HTMLDetailsElement>(".session-menu");
			disclosure.open = true;
			disclosure.dispatchEvent(new Event("toggle"));
			await updated();
			const help = [...disclosure.querySelectorAll<VscodeButton>(".menu vscode-button")].find(control => control.querySelector(":scope > span")?.textContent === "Help");
			check(help, "Missing composer Help");
			help.click();
			await updated();
			includes("#composer-shortcuts .composer-shortcuts-body > p", `Enter: ${label}`);
			element<VscodeButton>("#composer-shortcuts vscode-button").click();
			await submitDraft();
			const prompt = posts.filter(post => post.type === "prompt").at(-1);
			check(prompt?.text === message && prompt.delivery === delivery, `Incorrect delivery posted for ${message}`);
			check(!posts.some(post => post.type === "abort"), "Send requested an independent abort");
			send({ type: "promptResult", requestId: prompt.requestId, accepted: true });
		}
		check(posts.filter(post => post.type === "prompt").length === 2, "Command and ordinary message did not each send once");
	});
	run("idle Send options confirm a draft radio choice and Escape resets it without sending", async () => {
		init([], { meta: { ...meta, id: currentId, permissionMode: "ask", permissionState: { status: "ready", revision: 1 } } });
		const message = "  Review the proposal :: Check sources; Summarize findings\nKeep the review brief.  ";
		draft(message);
		await updated();
		const primary = element<VscodeButton>(".send-split > vscode-button.send");
		const trigger = element<VscodeButton>('.send-split > vscode-button.send-options[aria-label="Send options"][aria-controls="busy-send-chooser"]');
		check(primary.nextElementSibling === trigger && trigger.checkVisibility() && !trigger.disabled && trigger.getAttribute("aria-expanded") === "false", "Send did not expose adjacent primary and closed options controls");
		check(document.querySelectorAll('[aria-controls="busy-send-chooser"]').length === 1, "Idle Send exposed multiple dropdown triggers");
		const chooser = element("#busy-send-chooser.busy-send-chooser");
		check(!chooser.checkVisibility(), "Idle actions were available before opening Send options");
		trigger.click();
		await updated();
		check(chooser.checkVisibility() && trigger.getAttribute("aria-expanded") === "true", "The Send options chevron did not open the dropdown");
		const { immediate, queue, action } = idleSendControls();
		const fieldset = element<HTMLFieldSetElement>("fieldset.draft-send-options", chooser);
		const radios = [...fieldset.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
		check(chooser.querySelectorAll("fieldset").length === 1 && element("legend", fieldset).textContent?.trim() === "This draft" && radios.length === 2 && radios[0] === immediate && radios[1] === queue,
			"Idle dropdown did not expose a single This draft group with its two radios");
		for (const [radio, name] of [[immediate, "Send immediately"], [queue, "Queue new task"]] as const) {
			const label = radio.labels?.[0];
			check(label && label.htmlFor === radio.id && label.contains(radio) && label.checkVisibility() && label.textContent?.trim() === name, `Draft radio is missing its visible ${name} label`);
		}
		const description = document.getElementById(queue.getAttribute("aria-describedby") ?? "");
		check(description?.checkVisibility() && description.textContent?.includes("attachments"), "Queue new task did not describe what happens to attachments");
		const buttons = [...chooser.querySelectorAll<HTMLElement>("button, vscode-button")].filter(button => button.checkVisibility());
		check(buttons.length === 1 && buttons[0] === action && action.textContent === "Send", "Idle dropdown did not expose exactly one confirm button");
		check([immediate, queue, action].every(control => control.checkVisibility() && !control.disabled) && immediate.matches(":checked") && !queue.matches(":checked") && document.activeElement === immediate,
			"Idle dropdown did not enable the draft controls and focus its default radio");
		await browserStep("keyboard-arrow-down");
		check(queue.matches(":checked") && !immediate.matches(":checked") && document.activeElement === queue && action.textContent?.trim() === "Queue task", "Keyboard selection did not choose and advertise Queue new task");
		check(primary.getAttribute("aria-label") === "Queue new task" && text(".busy-send-hint") === "Enter: Queue new task", "Idle primary Send or Enter hint advertised the wrong destination");
		const queueRow = queue.labels?.[0]?.parentElement;
		check(queueRow, "Queue new task has no labelled row to indicate keyboard focus");
		const focusStyle = getComputedStyle(queueRow);
		check(focusStyle.outlineStyle !== "none" && parseFloat(focusStyle.outlineWidth) > 0, "The focused draft radio row did not show a keyboard focus outline");
		noSubmission();
		await browserStep("keyboard-escape");
		check(!chooser.checkVisibility() && trigger.getAttribute("aria-expanded") === "false" && document.activeElement === trigger, "Escape did not dismiss Send options and restore trigger focus");
		check(primary.getAttribute("aria-label") === "Send immediately", "Escape did not reset the idle send action");
		noSubmission();
		trigger.click();
		const reopened = idleSendControls();
		check(reopened.immediate.matches(":checked") && !reopened.queue.matches(":checked") && document.activeElement === reopened.immediate && reopened.action.textContent === "Send",
			"Reopening Send options carried over the discarded one-off action");
		const mounted = politeRegions();
		await browserStep("keyboard-arrow-down");
		check(reopened.queue.matches(":checked") && document.activeElement === reopened.queue, "Keyboard did not reach Queue new task after reopening");
		noSubmission();
		await browserStep("keyboard-enter");
		await updated();
		const [queued, duplicate] = posts.filter(post => post.type === "prompt");
		check(!duplicate && queued?.text === `/queue ${message.trim()}` && !("delivery" in queued), "Queue new task did not send the complete task command exactly once");
		const input = element<VscodeTextarea>(".input");
		check(input.value === message, "Queue new task cleared the draft before acknowledgement");
		check(trigger.disabled && trigger.getAttribute("aria-expanded") === "false" && !chooser.checkVisibility(), "Pending admission left dropdown actions available");
		check(input.shadowRoot?.activeElement === input.wrappedElement, "Queue new task did not refocus the composer");
		send({ type: "promptResult", requestId: queued.requestId, accepted: true });
		await updated();
		check(element<VscodeTextarea>(".input").value === "", "Queue acknowledgement did not clear the unchanged draft");
		assertDeliveryReceipt(mounted, "Task queued.");
		trigger.click();
		await updated();
		const empty = idleSendControls();
		check([empty.immediate, empty.queue, empty.action].every(control => control.checkVisibility() && control.disabled), "Idle Send did not disable both draft choices and confirmation when empty");
	}, false);
	for (const mode of ["idle", "working"] as const) {
		for (const activation of ["primary Send", "composer Enter"] as const) {
			run(`${mode} ${activation} queues the selected draft once without changing the default`, async () => {
				const working = mode === "working";
				if (working) busy();
				else send({ type: "meta", meta: { ...meta, id: currentId, permissionState: { status: "ready" } } });
				const message = "Review the next proposal";
				draft(message);
				const primary = element<VscodeButton>(".send");
				const trigger = element<VscodeButton>(".send-options");
				const chooser = element("#busy-send-chooser");
				const input = element<VscodeTextarea>(".input");
				await trigger.updateComplete;
				trigger.click();
				if (working) element<HTMLInputElement>('input[type="radio"][data-delivery="followUp"]', chooser).click();
				const queue = queueDraftRadio(chooser);
				queue.click();
				check(queue.checked && sendChooserAction().textContent?.trim() === "Queue task", "Selecting a task did not update the checked radio and confirmation");
				noSubmission();
				if (activation === "composer Enter") {
					input.wrappedElement.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, composed: true }));
					input.focus();
					check(!chooser.checkVisibility() && input.shadowRoot?.activeElement === input.wrappedElement, "An outside press did not dismiss the chooser and let the composer take focus");
				}
				check(primary.getAttribute("aria-label") === "Queue new task" && element(".busy-send-hint").checkVisibility() && text(".busy-send-hint") === "Enter: Queue new task",
					"Selecting a task did not update the primary Send and Enter destinations");
				const mounted = politeRegions();
				if (activation === "primary Send") await submitDraft();
				else await browserStep("keyboard-enter");
				const [queued, duplicate] = posts.filter(post => post.type === "prompt");
				check(!duplicate && queued?.text === `/queue ${message}` && !("delivery" in queued), `${activation} did not queue the new task exactly once`);
				check(!posts.some(post => post.type === "abort"), "Queue new task interrupted current work");
				check(!chooser.checkVisibility() && input.shadowRoot?.activeElement === input.wrappedElement, `${activation} did not leave focus in the composer`);
				send({ type: "promptResult", requestId: queued.requestId, accepted: true });
				assertDeliveryReceipt(mounted, "Task queued.");
				check(primary.getAttribute("aria-label") === (working ? "Queue follow-up" : "Send immediately"), "Queue acknowledgement did not restore the previous primary action");
				draft("Continue the conversation");
				await submitDraft();
				const prompts = posts.filter(post => post.type === "prompt");
				const sent = prompts[1];
				check(prompts.length === 2 && sent?.text === "Continue the conversation" && sent.delivery === (working ? "followUp" : undefined), "The next ordinary draft did not use the prior default");
				send({ type: "promptResult", requestId: sent.requestId, accepted: true });
			});
		}
		for (const change of ["activity change", "composer context"] as const) {
			run(`${change} resets a one-off task from ${mode} without sending`, async () => {
				const working = mode === "working";
				if (working) busy("followUp");
				else send({ type: "meta", meta: { ...meta, id: currentId, permissionState: { status: "ready" } } });
				draft("Keep this draft");
				const trigger = element<VscodeButton>(".send-options");
				await trigger.updateComplete;
				trigger.click();
				queueDraftRadio().click();
				check(element(".send").getAttribute("aria-label") === "Queue new task", "Setup did not select the one-off action");
				if (change === "composer context") {
					send({ type: "composerContext", context: { sessionId: currentId, generation: caseNumber + 1 } });
				} else if (working) {
					send({ type: "meta", meta: { ...meta, id: currentId, permissionState: { status: "ready" } } });
					send({ type: "state", state: baseState });
				} else busy();
				const expected = change === "activity change" ? (working ? "Send immediately" : "Steer current turn") : (working ? "Queue follow-up" : "Send immediately");
				check(!element("#busy-send-chooser").checkVisibility() && element(".send").getAttribute("aria-label") === expected, `${change} carried over the one-off action or left its chooser open`);
				check(element<VscodeTextarea>(".input").value === "Keep this draft", `${change} discarded the unsent draft`);
				trigger.click();
				check(!queueDraftRadio().checked, `${change} left Queue new task selected on reopen`);
				noSubmission();
			});
		}
	}
	run("working Send options separate the one-off task from session defaults and Enter confirms the selected radio", async () => {
		busy(); draft("Check the proposal");
		const trigger = element<VscodeButton>(".send-options");
		await trigger.updateComplete;
		trigger.click();
		await updated();
		const chooser = element(".busy-send-chooser");
		const [draftOptions, sessionOptions, extra] = chooser.querySelectorAll<HTMLFieldSetElement>("fieldset");
		check(draftOptions && sessionOptions && !extra && element("legend", draftOptions).textContent?.trim() === "This draft"
			&& element("legend", sessionOptions).textContent?.startsWith("Send while working"), "Working dropdown did not expose This draft before Send while working");
		const queue = queueDraftRadio(chooser);
		const queueLabel = queue.labels?.[0];
		check(draftOptions.querySelectorAll('input[type="radio"]').length === 1 && queue.checkVisibility() && !queue.disabled
			&& queueLabel?.checkVisibility() && queueLabel.textContent?.trim() === "Queue new task", "Working This draft group did not expose only Queue new task");
		const checkedRadios = () => chooser.querySelectorAll('input[type="radio"]:checked');
		const steer = element<HTMLInputElement>('[data-delivery="steer"]', sessionOptions);
		const followUp = element<HTMLInputElement>('[data-delivery="followUp"]', sessionOptions);
		const action = sendChooserAction();
		check(checkedRadios().length === 1 && steer.checked && document.activeElement === steer && action.checkVisibility() && !action.disabled && action.textContent === "Steer current turn",
			"Working dropdown did not focus and advertise the default steering action");
		await browserStep("keyboard-arrow-up");
		check(checkedRadios().length === 1 && queue.checked && document.activeElement === queue, "ArrowUp did not select the one-off task exclusively across both fieldsets");
		noSubmission();
		followUp.focus();
		followUp.click();
		check(checkedRadios().length === 1 && followUp.checked && action.textContent?.trim() === "Queue follow-up", "Selecting follow-up did not replace the one-off task and update the footer");
		noSubmission();
		await browserStep("keyboard-enter");
		const [sent, duplicate] = posts.filter(post => post.type === "prompt");
		check(!duplicate && sent?.text === "Check the proposal" && sent.delivery === "followUp", "Enter on the working radio did not submit the selected delivery exactly once");
		const input = element<VscodeTextarea>(".input");
		check(!chooser.checkVisibility() && input.shadowRoot?.activeElement === input.wrappedElement && input.value === "Check the proposal",
			"Working radio confirmation did not dismiss the chooser and refocus the unacknowledged draft");
		send({ type: "promptResult", requestId: sent.requestId, accepted: true });
		draft("Continue after this turn");
		await updated();
		includes(".busy-send-hint", "Queue follow-up");
		trigger.click();
		const nextAction = sendChooserAction();
		await nextAction.updateComplete;
		check(document.activeElement === element('[data-delivery="followUp"]:checked', chooser) && nextAction.textContent === "Queue follow-up",
			"Confirming with Enter did not retain the working preference for the next draft");
		nextAction.click();
		const prompts = posts.filter(post => post.type === "prompt");
		const next = prompts[1];
		check(prompts.length === 2 && next?.text === "Continue after this turn" && next.delivery === "followUp", "The footer button did not submit the same selected delivery as radio Enter");
		send({ type: "promptResult", requestId: next.requestId, accepted: true });
	});
	for (const mode of ["idle", "working"] as const) {
		run(`${mode} Queue new task retains mixed attachments and text through rejection and matching acknowledgement`, async () => {
			const message = "Review the screenshot and context";
			const draftId = "mixed-task-draft";
			init([], { meta: { ...meta, id: currentId, permissionMode: "ask", permissionState: { status: "ready", revision: 1 } }, draft: { id: draftId, text: message } });
			if (mode === "working") busy("followUp");
			send({ type: "attachFiles", images: [taskScreenshot], files: [taskFile] });
			const input = element<VscodeTextarea>(".input");
			const trigger = element<VscodeButton>(".send-options");
			const mounted = politeRegions();
			const receipt = "Task queued.";
			let rejectedRequestId: number | undefined;
			for (const attempt of [1, 2]) {
				await updated();
				trigger.click();
				const queue = queueDraftRadio();
				const action = sendChooserAction();
				await action.updateComplete;
				const defaultSelected = mode === "working"
					? element<HTMLInputElement>('fieldset.busy-send-options input[type="radio"][data-delivery="followUp"]').checked
					: idleSendControls().immediate.checked;
				check(defaultSelected && !queue.checked, "Opening the chooser inherited a previously submitted one-off task");
				check(queue.checkVisibility() && !queue.disabled, "Queue new task was unavailable for a mixed draft");
				queue.click();
				check(sendChooserAction().textContent?.trim() === "Queue task", "Queue new task did not expose its confirmation label");
				check(posts.filter(post => post.type === "prompt").length === attempt - 1, "Selecting Queue new task submitted a mixed draft before confirmation");
				action.click();
				input.wrappedElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", altKey: true, bubbles: true, composed: true, cancelable: true }));
				const prompts = posts.filter(post => post.type === "prompt");
				const prompt = prompts.at(-1);
				check(prompts.length === attempt && prompt?.text === `/queue ${message}` && !("delivery" in prompt) && typeof prompt.requestId === "number" && prompt.requestId !== rejectedRequestId,
					"Queue new task did not send the draft once as a new task request");
				checkTaskScreenshot(prompt, [taskFile]);
				checkTaskAttachmentIds(prompt, 2);
				check(prompt.draftId === draftId, "Queue new task did not identify the submitted draft");
				if (rejectedRequestId !== undefined) send({ type: "promptResult", requestId: rejectedRequestId, accepted: true });
				checkRetainedTaskDraft(message, taskScreenshotUrl, "Pending submission or a stale acknowledgement discarded the draft");
				check(!politeRegions().some(region => region.textContent?.includes(receipt)), "An unaccepted task announced success");
				if (attempt === 1) {
					const failure = "The task was not saved.";
					send({ type: "promptResult", requestId: prompt.requestId, accepted: false, message: failure });
					check(visibleDeliveryText(failure) && posts.filter(post => post.type === "prompt").length === attempt
						&& !politeRegions().some(region => region.textContent?.includes(receipt)), "Queue rejection did not report the failure without fallback or a success receipt");
					checkRetainedTaskDraft(message, taskScreenshotUrl, "Queue rejection discarded a draft attachment or text");
					check(element(".send").getAttribute("aria-label") === (mode === "working" ? "Queue follow-up" : "Send immediately"), "A rejected task changed the retained draft's default action");
					rejectedRequestId = prompt.requestId;
				} else send({ type: "promptResult", requestId: prompt.requestId, accepted: true });
			}
			check(input.value === "" && !document.querySelector(screenshotSelector) && !document.querySelector(taskFileSelector),
				"Matching acknowledgement did not clear the submitted text and both attachments");
			assertDeliveryReceipt(mounted, receipt);
			check(posts.filter(post => post.type === "prompt").length === 2 && !posts.some(post => post.type === "abort"), "Queue admission retried or interrupted the active turn");
		}, false);
	}
	for (const mode of ["idle", "working"] as const) {
		run(`${mode} Queue new task confirmation submits a picked file without text or images`, async () => {
			init([], { meta: { ...meta, id: currentId, permissionMode: "ask", permissionState: { status: "ready", revision: 1 } }, draft: null });
			if (mode === "working") busy("followUp");
			send({ type: "attachFiles", images: [], files: [taskFile] });
			await updated();
			element<VscodeButton>(".send-options").click();
			const queue = queueDraftRadio();
			check(queue.checkVisibility() && !queue.disabled, "A file-only draft could not choose Queue new task");
			queue.click();
			noSubmission();
			sendChooserAction().click();
			const [prompt, duplicate] = posts.filter(post => post.type === "prompt");
			check(!duplicate && prompt?.text === "/queue " && !("delivery" in prompt) && Array.isArray(prompt.images) && prompt.images.length === 0,
				"Queue new task did not submit the file-only draft exactly once");
			checkTaskFiles(prompt, [taskFile]);
			checkTaskAttachmentIds(prompt, 1);
			check(text(taskFileSelector).includes(taskFile.name), "Pending admission cleared the picked file");
			send({ type: "promptResult", requestId: prompt.requestId, accepted: true });
			check(!document.querySelector(taskFileSelector), "Matching acknowledgement did not clear the picked file");
		}, false);
	}
	for (const activation of ["Alt+Enter", "/queue", "Alt+Enter with /queue"] as const) {
		run(`${activation} queues a new task without changing the working preference`, async () => {
			busy(); draft(activation === "Alt+Enter" ? "Shortcut task" : "/queue Shortcut task");
			await element<VscodeButton>(".send-options").updateComplete;
			element<VscodeButton>(".send-options").click();
			element<HTMLInputElement>('[data-delivery="interrupt"]').click();
			const mounted = politeRegions();
			if (activation === "/queue") await submitDraft();
			else element<VscodeTextarea>(".input").wrappedElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", altKey: true, bubbles: true, composed: true, cancelable: true }));
			const [prompt, duplicate] = posts.filter(post => post.type === "prompt");
			check(!duplicate && prompt?.text === "/queue Shortcut task" && !("delivery" in prompt), `${activation} did not queue exactly once outside the working delivery`);
			send({ type: "promptResult", requestId: prompt.requestId, accepted: true });
			assertDeliveryReceipt(mounted, "Task queued.");
			includes(".busy-send-hint", "Interrupt and send");
		});
	}
	run("Queue new task preserves editor-context text and queues it once", async () => {
		init([], { draft: null });
		busy("followUp");
		const message = "Review the selected editor context";
		ui("set_editor_text", { text: message });
		await updated();
		check(element<VscodeTextarea>(".input").value === message, "Editor context did not become the composer draft");
		element<VscodeButton>(".send-options").click();
		queueDraftRadio().click();
		noSubmission();
		const mounted = politeRegions();
		await submitDraft();
		const [queued, duplicate] = posts.filter(post => post.type === "prompt");
		check(!duplicate && queued?.text === `/queue ${message}` && !("delivery" in queued), "Queue new task changed editor-context text or submitted it more than once");
		send({ type: "promptResult", requestId: queued.requestId, accepted: true });
		check(element<VscodeTextarea>(".input").value === "", "Matching task acknowledgement did not clear editor-context text");
		assertDeliveryReceipt(mounted, "Task queued.");
		includes(".busy-send-hint", "Queue follow-up");
	}, false);
	for (const modifier of ["Ctrl", "Cmd"] as const) {
		run(`${modifier}+Shift+Enter queues a pasted image without text or changing busy delivery`, async () => {
			busy("followUp");
			await stageTaskScreenshot("paste");
			element<VscodeTextarea>(".input").wrappedElement.dispatchEvent(new KeyboardEvent("keydown", {
				key: "Enter", ctrlKey: modifier === "Ctrl", metaKey: modifier === "Cmd", shiftKey: true, bubbles: true, composed: true, cancelable: true,
			}));
			const [prompt, duplicate] = posts.filter(post => post.type === "prompt");
			check(!duplicate && prompt?.text === "/queue " && prompt.delivery === undefined, "Task shortcut did not queue the image-only draft exactly once");
			checkTaskScreenshot(prompt);
			send({ type: "promptResult", requestId: prompt.requestId, accepted: true });
			check(!document.querySelector(screenshotSelector), "Matching acknowledgement did not clear the pasted screenshot");
			includes(".busy-send-hint", "Queue follow-up");
		});
	}
	for (const command of ["/task", "/queue"]) {
		run(`Queue new task preserves typed ${command} with a pasted image and empty file`, async () => {
			init([], { draft: null });
			busy();
			const file = new File([], "empty.txt", { type: "text/plain" });
			await stageTaskScreenshot("paste", file);
			draft(command);
			await updated();
			element<VscodeButton>(".send-options").click();
			queueDraftRadio().click();
			noSubmission();
			sendChooserAction().click();
			const [prompt, duplicate] = posts.filter(post => post.type === "prompt");
			check(!duplicate && prompt?.text === command && !("delivery" in prompt), "Queue new task changed the typed task prefix or submitted twice");
			checkTaskScreenshot(prompt, [{ name: file.name, mimeType: file.type, size: 0, data: "" }]);
			checkTaskAttachmentIds(prompt, 2);
			send({ type: "promptResult", requestId: prompt.requestId, accepted: true });
			check(element<VscodeTextarea>(".input").value === "" && !document.querySelector(screenshotSelector) && !document.querySelector(taskFileSelector),
				"Matching command acknowledgement did not clear the draft and both attachments");
		}, false);
	}
	run("Help exposes live composer shortcuts without sending or interrupting", async () => {
		busy("followUp"); draft("Keep help draft");
		const disclosure = element<HTMLDetailsElement>(".session-menu");
		disclosure.open = true;
		disclosure.dispatchEvent(new Event("toggle"));
		await updated();
		const help = [...document.querySelectorAll<VscodeButton>(".menu vscode-button")].find(button => button.querySelector(":scope > span")?.textContent === "Help");
		check(help, "Session actions did not expose Help"); help.click();
		await updated();
		const surface = element<HTMLDetailsElement>("#composer-shortcuts");
		check(surface.open && !surface.classList.contains("hidden"), "Help did not open the shortcut surface");
		for (const shortcut of ["Enter: Queue follow-up", "Shift+Enter", "Escape", "Tasks accept text, images, and other file attachments, alone or together."]) check(surface.textContent?.includes(shortcut), `Help omitted ${shortcut}`);
		check(element<VscodeTextarea>(".input").value === "Keep help draft", "Help mutated composer draft");
		check(!posts.some(post => post.type === "prompt" || post.type === "abort"), "Help sent or interrupted work");
		const close = [...surface.querySelectorAll<VscodeButton>("vscode-button")].find(button => button.textContent === "Close help");
		check(close, "Help has no close action"); close.click();
		check(!surface.open && surface.classList.contains("hidden"), "Close help did not dismiss shortcuts");
	});
	for (const outcome of ["accepted", "edited", "rejected", "unrelated request"] as const) {
		run(`a compaction refresh reconciles only the submitted draft: ${outcome}`, async () => {
			send({ type: "meta", meta: { ...meta, id: currentId, permissionState: { status: "ready" } } });
			draft("/compact");
			check(element(".send").getAttribute("aria-label") === "Send immediately", "An idle slash command did not retain the primary Send name");
			await submitDraft();
			const prompt = posts.find(post => post.type === "prompt");
			check(prompt?.text === "/compact" && typeof prompt.requestId === "number", "Missing compaction request");
			const retainPromptId = outcome === "unrelated request" ? prompt.requestId + 1 : prompt.requestId;
			send({ type: "composerContext", context: { sessionId: currentId, generation: caseNumber + 1 }, retainPromptId });
			if (outcome === "edited") draft("Newer draft");
			send({ type: "promptResult", requestId: prompt.requestId, accepted: outcome !== "rejected" });
			await updated();
			const expected = outcome === "accepted" ? "" : outcome === "edited" ? "Newer draft" : "/compact";
			check(element<VscodeTextarea>(".input").value === expected, "Compaction acknowledgement reconciled the wrong draft");
		});
	}
	run("pending admission retains newer edits and rejected delivery retains the original draft", async () => {
		busy(); draft("Original request");
		await submitDraft();
		const first = posts.find(post => post.type === "prompt");
		check(first, "Send did not request admission");
		draft("Newer unsent edits");
		await updated();
		for (const selector of [".send", ".send-options"]) {
			const button = element<VscodeButton>(selector);
			check(button.checkVisibility() && button.disabled, `Pending admission did not disable ${selector}`);
			button.click();
		}
		check(!element(".busy-send-chooser").checkVisibility() && posts.filter(post => post.type === "prompt").length === 1, "Pending admission allowed opening the dropdown or duplicate submission");
		send({ type: "promptResult", requestId: first.requestId, accepted: true });
		await updated();
		check(element<VscodeTextarea>(".input").value === "Newer unsent edits", "Admission acknowledgement discarded newer draft edits");
		await submitDraft();
		const second = posts.filter(post => post.type === "prompt").at(-1);
		check(second && second.requestId !== first.requestId, "Next draft did not receive its own admission request");
		send({ type: "promptResult", requestId: second.requestId, accepted: false, message: "Delivery rejected" });
		await updated();
		check(element<VscodeTextarea>(".input").value === "Newer unsent edits" && !element<VscodeButton>(".send").disabled, "Rejected admission discarded draft or prevented retry");
		check(visibleDeliveryText("Delivery rejected") && !visibleDeliveryText("Sending…"), "Rejection did not replace pending progress with a visible error");
		check(!politeRegions().some(region => region.textContent?.includes("Steering sent to the current turn.")), "Rejected delivery announced success");
		event({ type: "agent_start" });
		check(visibleDeliveryText("Delivery rejected"), "Agent activity hid the rejection");
	});
	for (const outcome of ["timeout", "context change"] as const) {
		run(`${outcome} leaves visible admission uncertainty and ignores late success`, async () => {
			busy(); draft("Keep this request");
			const file = { name: "context.txt", path: "/project/context.txt", mimeType: "text/plain" };
			send({ type: "attachFiles", images: [], files: [file] });
			await submitDraft();
			const prompt = posts.find(post => post.type === "prompt");
			check(prompt && visibleDeliveryText("Sending…"), "The request never entered visible pending admission");
			const timeout = "Timed out waiting for omp; the command may have been accepted. It has not been replayed.";
			const notice = outcome === "timeout" ? timeout : "Session context changed before admission was reconciled";
			if (outcome === "timeout") send({ type: "promptResult", requestId: prompt.requestId, accepted: false, message: timeout });
			else send({ type: "composerContext", context: { sessionId: currentId, generation: caseNumber + 1 } });
			check(visibleDeliveryText(notice) && !visibleDeliveryText("Sending…"), "The uncertain outcome did not replace pending progress");
			send({ type: "promptResult", requestId: prompt.requestId, accepted: true });
			event({ type: "agent_start" });
			await updated();
			check(visibleDeliveryText(notice) && !visibleDeliveryText("Sending…"), "The uncertain outcome was not retained visibly after late messages");
			check(!politeRegions().some(region => region.textContent?.includes("Steering sent to the current turn.")), "A late success was announced after admission was no longer pending");
			check(element<VscodeTextarea>(".input").value === "Keep this request" && text(".attachments").includes(file.name), "The uncertain outcome lost the draft or its attachment");
			check(posts.filter(post => post.type === "prompt").length === 1, "The uncertain request was replayed");
		});
	}
	for (const accepted of [true, false]) {
		run(`${accepted ? "accepted" : "rejected"} attachment admission ${accepted ? "removes only the submitted attachment" : "retains both attachments and the newer draft"}`, async () => {
			busy(); draft("First draft");
			const fileA = { name: "A.txt", path: "/project/A.txt", mimeType: "text/plain" };
			const fileB = { name: "B.txt", path: "/project/B.txt", mimeType: "text/plain" };
			send({ type: "attachFiles", images: [], files: [fileA] });
			await submitDraft();
			const first = posts.find(post => post.type === "prompt");
			check(first?.text === "First draft" && Array.isArray(first.files) && first.files.length === 1 && first.files[0]?.path === fileA.path, "First admission did not include only A");
			send({ type: "attachFiles", images: [], files: [fileB] });
			if (!accepted) draft("Newer draft");
			send({ type: "promptResult", requestId: first.requestId, accepted });
			await updated();
			const chips = text(".attachments");
			check(chips.includes(fileB.name) && chips.includes(fileA.name) === !accepted, "Admission acknowledged the wrong attachment chips");
			if (accepted) draft("Send B next");
			await submitDraft();
			const prompts = posts.filter(post => post.type === "prompt");
			const next = prompts[1];
			const expected = accepted ? [fileB.path] : [fileA.path, fileB.path];
			const files = next?.files;
			check(prompts.length === 2 && next?.text === (accepted ? "Send B next" : "Newer draft"), "Next send used the wrong draft");
			check(Array.isArray(files) && files.length === expected.length && expected.every(path => files.some(file => file?.path === path)), "Next send used the wrong attachment payload");
			send({ type: "promptResult", requestId: next.requestId, accepted: true });
		});
	}
	for (const ingress of ["paste", "drop", "failed paste"] as const) {
		run(`${ingress} blocks sending and queueing until all attachment reads settle`, async () => {
			busy(); draft("Keep this text");
			const input = element<VscodeTextarea>(".input");
			const primary = element<VscodeButton>(".send");
			const trigger = element<VscodeButton>(".send-options");
			const statusSelector = '.attachment-read-status[role="status"]';
			await updated();
			trigger.click();
			await updated();
			const action = sendChooserAction();
			check(action.checkVisibility() && !action.disabled, "Draft was not sendable before attaching a file");
			trigger.click();
			const attachments = [{ name: "pending.txt", contents: "contents" }];
			if (ingress === "drop") attachments.push({ name: "second.txt", contents: "other bytes" });
			const transfer = new DataTransfer();
			for (const { name, contents } of attachments) transfer.items.add(new File([contents], name, { type: "text/plain" }));
			const nativeRead = FileReader.prototype.readAsDataURL;
			const reads: Array<{ reader: FileReader; blob: Blob }> = [];
			FileReader.prototype.readAsDataURL = function (this: FileReader, blob: Blob) { reads.push({ reader: this, blob }); };
			try {
				const options = { bubbles: true, composed: true, cancelable: true };
				if (ingress === "drop") element(".transcript").dispatchEvent(new DragEvent("drop", { ...options, dataTransfer: transfer }));
				else input.wrappedElement.dispatchEvent(new ClipboardEvent("paste", { ...options, clipboardData: transfer }));
				await updated();
				check(reads.length > 0, "File event did not begin reading the attached file");
				const status = element(statusSelector);
				check(status.checkVisibility() && status.textContent?.includes("Reading attachments"), "Pending file read did not show visible progress");
				check(primary.disabled, "Pending file read left primary Send enabled");
				primary.click();
				check(trigger.checkVisibility() && !trigger.disabled, "Pending file read disabled the Send options trigger");
				trigger.click();
				await updated();
				check(action.checkVisibility() && action.disabled, "Pending file read did not disable confirmation");
				action.click();
				const followUp = element<HTMLInputElement>('[data-delivery="followUp"]');
				check(followUp.checkVisibility() && !followUp.disabled, "Pending file reads blocked changing the busy delivery preference");
				followUp.click();
				followUp.focus();
				check(followUp.checked, "Busy delivery could not be selected during a pending read");
				followUp.dispatchEvent(new KeyboardEvent("keydown", { ...options, key: "Enter" }));
				for (const altKey of [false, true]) input.wrappedElement.dispatchEvent(new KeyboardEvent("keydown", { ...options, key: "Enter", altKey }));
				noSubmission();
				if (ingress === "failed paste") reads[0].reader.dispatchEvent(new ProgressEvent("error"));
				else {
					for (const [index, attachment] of attachments.entries()) {
						const read = reads.shift();
						check(read, `No pending read for ${attachment.name}`);
						if (index > 0) {
							send({ type: "composerContext", context: { sessionId: currentId, generation: caseNumber + 1 } });
							if (trigger.getAttribute("aria-expanded") !== "true") trigger.click();
							await updated();
							check(element(statusSelector).checkVisibility() && primary.disabled && action.checkVisibility() && action.disabled, "Finishing one read released the draft controls before the remaining file was ready");
							input.wrappedElement.dispatchEvent(new KeyboardEvent("keydown", { ...options, key: "Enter" }));
							noSubmission();
						}
						const { promise: loaded, resolve } = Promise.withResolvers<void>();
						read.reader.addEventListener("loadend", () => resolve(), { once: true });
						nativeRead.call(read.reader, read.blob);
						await loaded;
						await updated();
					}
				}
				await updated();
				flush();
				noSubmission();
				if (trigger.getAttribute("aria-expanded") !== "true") trigger.click();
				await updated();
				check(!document.querySelector(statusSelector)?.checkVisibility() && !primary.disabled && action.checkVisibility() && !action.disabled && input.value === "Keep this text",
					"Settled read left draft controls blocked or lost the draft");
				if (ingress === "failed paste") {
					includes(".notice.warning", "pending.txt could not be read and was not attached");
					check(element(".notice.warning").checkVisibility(), "Read failure warning was not visible");
					check(!text(".attachments").includes(attachments[0].name), "A failed read appeared as a staged file");
				} else {
					for (const { name } of attachments) includes(".attachments", name);
					await submitDraft();
					const prompts = posts.filter(post => post.type === "prompt");
					const prompt = prompts[0];
					check(prompts.length === 1 && prompt?.text === "Keep this text" && prompt.delivery === "followUp", "Explicit Send lost the draft or selected delivery, or submitted more than once");
					const files = prompt.files;
					check(Array.isArray(files) && files.length === attachments.length && attachments.every(({ name, contents }) => files.some(file => file?.name === name && file.data === btoa(contents))), "Explicit Send lost or misread attachment bytes");
					send({ type: "promptResult", requestId: prompt.requestId, accepted: true });
				}
			} finally {
				FileReader.prototype.readAsDataURL = nativeRead;
			}
		});
	}
	run("composing Escape is left to the IME and ordinary Escape does not interrupt work", () => {
		busy(); draft("Draft while working");
		const input = element<VscodeTextarea>(".input");
		input.focus();
		const options = { key: "Escape", bubbles: true, composed: true, cancelable: true };
		const composing = new KeyboardEvent("keydown", { ...options, isComposing: true });
		input.wrappedElement.dispatchEvent(composing);
		check(!composing.defaultPrevented && !posts.some(post => post.type === "abort"), "Composing Escape was consumed or interrupted active work");
		input.wrappedElement.dispatchEvent(new KeyboardEvent("keydown", options));
		check(!posts.some(post => post.type === "abort"), "Ordinary Escape interrupted active work");
		check(input.value === "Draft while working", "Escape changed the draft");
	});
	run("interruption acknowledgement is pending outcome and prevents duplicate interruption", async () => {
		busy(); draft("Retained while interrupting");
		event({ type: "agent_start" });
		check(element(".footer .elapsed").checkVisibility(), "Started work did not show elapsed time before interruption");
		send({ type: "state", state: { ...baseState, isStreaming: true, todoPhases: [{ name: "Plan", tasks: [{ content: "Unfinished work", status: "in_progress" }] }] } });
		await updated();
		const stop = element<VscodeButton>(".stop"); stop.click();
		const aborts = posts.filter(post => post.type === "abort");
		check(aborts.length === 1 && typeof aborts[0].requestId === "number", "Interruption did not post one correlated request");
		check(!document.querySelector(".footer .elapsed"), "Elapsed time remained visible while interruption was pending");
		await updated();
		check(stop.disabled, "Pending interruption permits duplicate requests");
		stop.click();
		check(posts.filter(post => post.type === "abort").length === 1, "Pending interruption posted duplicate request");
		send({ type: "abortResult", requestId: aborts[0].requestId, accepted: true });
		await updated();
		includes(".delivery-status", "awaiting reported outcome");
		includes(".todos", "Unfinished work");
		check(element<VscodeTextarea>(".input").value === "Retained while interrupting" && stop.disabled, "Acknowledgement cleared the draft or claimed interruption was complete");
		for (const selector of [".send", ".send-options"]) {
			const button = element<VscodeButton>(selector);
			check(button.checkVisibility() && button.disabled, `Pending interruption did not disable ${selector}`);
			button.click();
		}
		check(!element(".busy-send-chooser").checkVisibility(), "Pending interruption allowed opening Send options");
		noSubmission();
	});
	run("session menu groups and raw wrapping preserve exact evidence and output layout", async () => {
		toolEvidence({ eval: { showCompleteArguments: true } });
		const long = "unchanged serialized payload ".repeat(12);
		const args = { path: "xd://eval", content: JSON.stringify({ language: "js", code: long }) };
		const shortArgs = { path: "xd://eval", content: "{}" };
		for (const [toolCallId, transport] of [["long-wrap", args], ["short-wrap", shortArgs]] as const) {
			event({ type: "tool_execution_start", toolCallId, toolName: "write", args: transport });
			event({ type: "tool_execution_end", toolCallId, toolName: "write", result: { content: long, details: { xdev: { mode: "execute", tool: "eval", args: { language: "js", code: long }, inner: { output: long } } } } });
		}
		event({ type: "message_end", messageId: "wrap-code", message: { role: "assistant", content: [{ type: "text", text: ["```text", long, "```"].join("\n") }] } });
		const tool = element<HTMLDetailsElement>('[data-tool-call-id="long-wrap"]'); tool.open = true;
		const dispatch = tool.querySelector<HTMLDetailsElement>(".tool-dispatch")!; dispatch.open = true; dispatch.dispatchEvent(new Event("toggle"));
		const outer = tool.querySelector<HTMLDetailsElement>(".outer-dispatch-arguments")!; outer.open = true; outer.dispatchEvent(new Event("toggle"));
		const record = outer.querySelector("pre")!;
		const exact = record.textContent;
		check(exact === JSON.stringify(args, null, 2) && record.dataset.wrapEligible === "true", "Long outer arguments must remain complete and wrapping eligible");
		check(element('[data-tool-call-id="short-wrap"] .outer-dispatch-arguments pre').dataset.wrapEligible === "false", "Short arguments became wrapping eligible");
		const output = tool.querySelector<HTMLElement>(".tool-output pre.out")!;
		const code = element(".transcript > .msg.assistant .md pre code");
		check(output, "Missing received tool output");
		const outputWhitespace = getComputedStyle(output).whiteSpace;
		const codeWhitespace = getComputedStyle(code).whiteSpace;
		const disclosure = element<HTMLDetailsElement>(".session-menu"); disclosure.open = true; disclosure.dispatchEvent(new Event("toggle"));
		await updated();
		const groups = [...document.querySelectorAll(".menu-group-label")].map(node => node.textContent);
		check(JSON.stringify(groups) === JSON.stringify(["Conversation & history", "Context & execution", "Copy & stats", "Account & help", "Session & diagnostics"]), "Session actions lost their named command groups");
		const hints = [...disclosure.querySelectorAll(".menu .kbd")].map(node => node.textContent);
		check(!hints.some(hint => hint?.startsWith("/export")), "Session actions still expose conversation export");
		check(hints.includes("/copy") && hints.includes("/cost") && hints.includes("/resume"), "Session actions lost copy, stats or resume");
		const toggle = [...document.querySelectorAll<VscodeButton>(".menu vscode-button")].find(button => button.textContent === "Wrap lines: off");
		check(toggle, "Session actions did not expose raw line wrapping");
		for (const wrap of [true, false]) {
			toggle.click(); await updated();
			check(toggle.getAttribute("aria-pressed") === String(wrap) && getComputedStyle(record).whiteSpace === (wrap ? "pre-wrap" : "pre"), "Wrapping control did not update eligible raw arguments");
			check(outer.querySelector("pre") === record && record.textContent === exact && tool.open && dispatch.open && outer.open && disclosure.open, "Wrapping changed exact text, DOM identity or disclosure state");
			check(getComputedStyle(output).whiteSpace === outputWhitespace && getComputedStyle(code).whiteSpace === codeWhitespace && !output.hasAttribute("data-wrap-eligible") && !code.hasAttribute("data-wrap-eligible"), "Raw wrapping affected output or code");
			const copy = outer.querySelector<VscodeButton>('vscode-button[title="Copy structured evidence (JSON)"]');
			check(copy, "Outer arguments have no exact copy action"); copy.click();
			check(posts.at(-1)?.type === "copy" && posts.at(-1)?.text === exact, "Wrapping changed copied argument bytes");
		}
		toolEvidence();
	});
	run("Cost matches the broad estimate in Context details and /cost is a separate notice", async () => {
		const costPill = ".footer .session-cost";
		const contextCost = '[data-usage-section="cost"] dd';
		const state = { ...baseState, tokensPerSecond: 42.4, contextUsage: { percent: 25, tokens: 250, contextWindow: 1000 } };
		send({ type: "meta", meta: { ...meta, id: currentId, cost: 12.346 } });
		send({ type: "state", state });
		const cost = element(costPill);
		check(cost.checkVisibility() && cost.textContent === "Cost: $12.35", "Footer did not show the broad estimate rounded to two decimals");
		check(cost.nextElementSibling?.textContent === "Last: 42 tok/s", "Cost must immediately precede Last");
		check(!text(".footer").includes("Shown") && !text(".header").includes("12.35"), "Cost or removed usage counters leaked into other persistent controls");
		includes(".context-pill", "Context: 25.0%");
		const details = element("#usage-details");
		check(details.hidden, "Cost details opened automatically");
		const focused = document.activeElement;
		cost.focus();
		cost.click();
		check(cost.tabIndex === -1 && document.activeElement === focused && details.hidden, "Informational Cost became focusable or opened usage details");
		element<VscodeButton>(".context-pill").click();
		check(text(contextCost) === "$12.35", "Context did not show the same rounded estimate as the footer");
		check(text('[data-usage-section="cost"]').includes("mapped root transcripts, subagents and model_usage side calls") && text('[data-usage-section="cost"]').includes("not an invoice"), "Broad estimated cost lost its source or estimate scope");
		for (const [cost, expected] of [[0, "$0.00"], [undefined, "—"], [Infinity, "—"], [99.25, "$99.25"]] as const) {
			send({ type: "meta", meta: { ...meta, id: currentId, cost } });
			check(!details.hidden && text(contextCost) === expected, `Context did not render estimated cost ${String(cost)} as ${expected}`);
			check(text(costPill) === `Cost: ${expected}`, `Footer did not render estimated cost ${String(cost)} as ${expected}`);
		}

		element(".context-pill").click();
		check(!document.querySelector(".transcript > .notice"), "A cost update added an unsolicited notice");
		const menu = element<HTMLDetailsElement>(".session-menu");
		menu.open = true;
		menu.dispatchEvent(new Event("toggle"));
		await updated();
		const stats = [...document.querySelectorAll(".session-menu .kbd")].find(hint => hint.textContent === "/cost")?.parentElement;
		check(stats, "Session menu has no explicit /cost action");
		stats.click();
		check(posts.at(-1)?.type === "command" && posts.at(-1)?.name === "stats", "/cost did not request session stats");
		send({ type: "notice", level: "info", markdown: true, text: "| | |\n|---|---|\n| Cost | $3.4560 |" });
		check(text(".transcript > .notice.md tr td:nth-child(2)") === "$3.4560", "Explicit /cost notice lost its separate native amount");
		check(text(costPill) === "Cost: $99.25", "Explicit /cost notice changed the footer estimate");
		element<VscodeButton>(".context-pill").click();
		check(!details.hidden && text(contextCost) === "$99.25", "Explicit /cost notice changed the Context estimate");
	});

	const compactAction = "[data-context-compact]";
	const autoAction = "[data-context-auto-compaction]";
	const liveContextActions: ContextActionsState = { generation: 1, writable: true, compacting: false, compactPending: false, autoCompactionPending: false, autoCompactionEnabled: true };
	function contextActions(overrides: Partial<ContextActionsState> = {}): void {
		send({ type: "contextActions", state: { ...liveContextActions, ...overrides } });
	}
	function contextRequests(name: "compact" | "toggleAutoCompact"): unknown[] {
		return posts.filter(post => post.type === "command" && post.name === name).map(request => request.contextGeneration);
	}
	function assertUnavailable(action: HTMLElement, expected: string): void {
		const reason = action.ownerDocument.getElementById(action.getAttribute("aria-describedby") ?? "");
		check(action.checkVisibility() && action.getAttribute("aria-disabled") === "true" && reason?.checkVisibility() && reason.textContent?.includes(expected),
			`${action.textContent} must be visible, unavailable and explain ${expected}; got ${reason?.textContent}`);
	}
	function contextMenuItem(label: string): VscodeButton {
		const menu = element<HTMLDetailsElement>(".session-menu");
		menu.open = true;
		menu.dispatchEvent(new Event("toggle"));
		const item = [...menu.querySelectorAll<VscodeButton>('[role="menuitem"]')].find(button => button.textContent?.startsWith(label));
		check(item, `Session menu has no ${label} action`);
		return item;
	}

	run("usage details require deliberate activation and preserve focus and scrolling through updates", async () => {
		contextActions();
		send({ type: "state", state: { ...baseState, contextUsage: { percent: 25.125, tokens: 250, contextWindow: 1000 } } });
		const pill = element<VscodeButton>(".context-pill");
		const details = element(`#${pill.getAttribute("aria-controls")}`);
		const action = element(autoAction);
		const content = element(".usage-details-content");
		check(pill.localName === "vscode-button" && pill.getAttribute("aria-haspopup") === "dialog" && pill.getAttribute("aria-expanded") === "false" && !pill.hasAttribute("aria-describedby"), "Context lacks button disclosure semantics");
		check(details.getAttribute("role") === "dialog" && document.getElementById(details.getAttribute("aria-labelledby")!)?.textContent === "Usage details" && content.getAttribute("role") === "region" && content.tabIndex === 0 && content.getAttribute("aria-label") === "Usage statistics", "Usage dialog or scroll region is not named");
		check(!details.querySelector(".usage-details-header :is(button, vscode-button)"), "Usage details retained a Close control");
		pill.dispatchEvent(new PointerEvent("pointerenter")); pill.focus();
		check(details.hidden, "Hover or keyboard focus opened usage details");
		const transcript = element(".transcript");
		const transcriptTop = transcript.scrollTop;
		const outerTop = window.scrollY;
		pill.click();
		check(!details.hidden && details.getClientRects().length > 0 && document.activeElement === content && pill.getAttribute("aria-expanded") === "true", "Click did not open and focus the usage region");
		check(getComputedStyle(content).outlineWidth === "2px" && transcript.scrollTop === transcriptTop && window.scrollY === outerTop, "Opening moved the reader or left the usage region without a focus ring");
		const actions = element(".usage-details-actions");
		const precedes = (first: Node, second: Node) => Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);
		check(precedes(element('[data-usage-section="context"] dd:last-child'), actions) && precedes(actions, element('[data-usage-section="latest"]')), "Context actions are not between the capacity and response breakdowns");
		check(JSON.stringify([...details.querySelectorAll('[data-usage-section="context"] dd')].map(value => value.textContent)) === JSON.stringify(["250", (1000).toLocaleString(), "750", "25.1%"]), "Context details lost counts, remaining capacity or precision");
		send({ type: "state", state: { ...baseState, contextUsage: { percent: 30.125, tokens: 300, contextWindow: 1000 } } });
		check(document.activeElement === content && !details.hidden && details.textContent?.includes("30.1%"), "State refresh lost the focused usage region or left stale details");
		details.style.maxHeight = "220px";
		content.scrollTop = 0;
		try {
			check(content.scrollHeight > content.clientHeight, "The usage fixture did not produce a local scroll range");
			await scrollWithKey(content, "welcome-end");
			check(content.scrollTop > 0, "The focused usage region did not accept keyboard scrolling");
			check(transcript.scrollTop === transcriptTop && window.scrollY === outerTop, "Scrolling usage details moved the chat or outer panel");
			content.scrollTop = 24;
			const scrollTop = content.scrollTop;
			action.focus({ preventScroll: true });
			check(scrollTop > 0 && document.activeElement === action, "Focus/scroll fixture did not establish the action as the current target");
			send({ type: "state", state: { ...baseState, contextUsage: { percent: 32, tokens: 320, contextWindow: 1000 } } });
			check(document.activeElement === action && element(autoAction) === action && element(".usage-details-content") === content && content.scrollTop === scrollTop, "Usage refresh lost the focused action or scroll position");
			includes('[data-usage-section="context"]', "32.0%");
		} finally { details.style.removeProperty("max-height"); }
		const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
		action.dispatchEvent(escape);
		check(details.hidden && escape.defaultPrevented && document.activeElement === pill && pill.getAttribute("aria-expanded") === "false", "Escape did not consume dismissal and restore trigger focus");
		check(transcript.scrollTop === transcriptTop && window.scrollY === outerTop, "Returning to the Context trigger moved the reader");
		send({ type: "state", state: { ...baseState, contextUsage: { percent: 30.125, tokens: 300, contextWindow: 1000 } } });
		pill.blur(); pill.focus();
		check(details.hidden && element(".context-pill") === pill, "Refresh or refocus reopened dismissed details or replaced trigger");
		for (const step of ["keyboard-enter", "keyboard-space"]) {
			await browserStep(step);
			check(!details.hidden && document.activeElement === content, `${step} did not open usage details on the region`);
			pill.click();
			check(details.hidden, "Context trigger did not toggle the popup closed");
			pill.focus();
		}
		check(contextRequests("compact").length === 0 && contextRequests("toggleAutoCompact").length === 0, "Opening or focusing usage details changed OMP state");
	});
	run("usage details dismiss outside without stealing focus and Escape never interrupts work", async () => {
		contextActions();
		send({ type: "meta", meta: { ...meta, id: currentId, status: "working" } });
		send({ type: "state", state: { ...baseState, isStreaming: true } });
		// State refresh creates a new Elements model button; wait for its reflected tabindex before simulating native pointer focus.
		await updated();
		const pill = element<VscodeButton>(".context-pill");
		const details = element("#usage-details");
		const target = element<VscodeButton>(".model-btn");
		target.focus();
		check(document.activeElement === target, "Outside dismissal fixture target is not focusable");
		pill.click();
		target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, composed: true })); target.focus();
		check(details.hidden && document.activeElement === target, "Outside pointer dismissal stole focus");
		pill.click(); target.focus();
		check(details.hidden && document.activeElement === target, "Focus departure failed to dismiss without restoring trigger focus");
		const after = document.createElement("button");
		after.textContent = "Outside usage details";
		document.body.append(after);
		try {
			pill.click();
			await browserStep("keyboard-tab");
			check(document.activeElement === element(compactAction) && !details.hidden, "Tab did not enter the current context actions");
			await browserStep("keyboard-tab");
			check(document.activeElement === element(autoAction) && !details.hidden, "Tab did not reach Auto-compaction");
			await browserStep("keyboard-tab");
			check(details.hidden && document.activeElement === after, "Tab out did not dismiss without stealing the destination's focus");
		} finally { after.remove(); }
		pill.click();
		element(".usage-details-content").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		await updated();
		check(details.hidden && document.activeElement === pill && !posts.some(post => post.type === "abort"), "Usage Escape interrupted work");
		noSubmission();
	});
	run("usage details survive readonly and disconnected refreshes but close on conversation changes and reset", () => {
		contextActions();
		const pill = element<VscodeButton>(".context-pill");
		const details = element("#usage-details");
		pill.click();
		send({ type: "connection", connected: false });
		send({ type: "meta", meta: { ...meta, id: currentId, status: "stopped", cost: 0 } });
		check(!details.hidden && !pill.disabled && document.activeElement === element(".usage-details-content"), "Readonly or disconnect refresh made existing details inaccessible");
		for (const action of [element(compactAction), element(autoAction)]) {
			assertUnavailable(action, "Session stopped");
			action.click();
		}
		pill.click();
		for (const label of ["Compact context", "Auto-compaction:"]) {
			const option = contextMenuItem(label);
			check(option.getAttribute("aria-disabled") === "true" && option.title.includes("Session stopped"), `${label} remains available in the stopped session menu`);
			option.click();
		}
		const menu = element<HTMLDetailsElement>(".session-menu");
		menu.open = false;
		menu.dispatchEvent(new Event("toggle"));
		pill.click();
		check(contextRequests("compact").length === 0 && contextRequests("toggleAutoCompact").length === 0, "Stopped chat accepted a Context mutation");
		const auto = element(autoAction);
		auto.focus({ preventScroll: true });
		init();
		check(!details.hidden && document.activeElement === auto, "Same-conversation initialization dismissed details or moved action focus");
		send({ type: "reset", conversationId: currentId, state: baseState, messages: [], inflight: null, runningTools: [], subagents: [], changes: [], diffGeneration: 0, inlineDiffSources: [], presentation: { statuses: {}, widgets: {} }, runtimeEvents: [] });
		check(details.hidden && document.activeElement === pill, "Reset retained open stale details or stranded focus");
		pill.click();
		auto.focus({ preventScroll: true });
		init([], { conversationId: `${currentId}-another` });
		check(details.hidden && document.activeElement === pill, "Conversation change retained stale open details");
	});
	run("auto-compaction keeps both placements on the confirmed value through pending changes and refusal", () => {
		contextActions();
		const pill = element(".context-pill");
		pill.click();
		const auto = element(autoAction);
		auto.focus();
		auto.click(); auto.click();
		check(JSON.stringify(contextRequests("toggleAutoCompact")) === "[1]", "Duplicate popup presses dispatched more than one toggle or lost its generation");
		assertUnavailable(auto, "change requested");
		check(document.activeElement === auto && auto.getAttribute("aria-pressed") === "true", "Pending toggle lost focus or displayed an unconfirmed state");
		contextActions({ autoCompactionPending: true });
		send({ type: "notice", level: "error", text: "OMP refused the auto-compaction change" });
		contextActions();
		includes(".transcript .notice", "OMP refused the auto-compaction change");
		check(auto.getAttribute("aria-pressed") === "true" && auto.getAttribute("aria-disabled") !== "true" && document.activeElement === auto, "Refused toggle did not retain the last confirmed state and allow retry");
		auto.click();
		contextActions(); // An older availability snapshot can overtake our pending UI update.
		auto.click();
		check(JSON.stringify(contextRequests("toggleAutoCompact")) === "[1,1]", "Earlier availability re-enabled a toggle before its pending snapshot");
		send({ type: "state", state: { ...baseState, autoCompactionEnabled: false } });
		check(auto.getAttribute("aria-pressed") === "true", "An unrelated session-state refresh changed the toggle before its action snapshot");
		contextActions({ autoCompactionPending: true });
		contextActions({ autoCompactionEnabled: false });
		check(auto.getAttribute("aria-pressed") === "false" && auto.textContent?.endsWith("Off"), "Confirmed Off did not update the open popup");
		pill.click();
		const dropdown = contextMenuItem("Auto-compaction: off");
		dropdown.click();
		pill.click(); auto.click();
		check(JSON.stringify(contextRequests("toggleAutoCompact")) === "[1,1,1]", "Dropdown toggle or cross-placement pending guard routed the wrong number of requests");
		assertUnavailable(auto, "change requested");
		check(auto.getAttribute("aria-pressed") === "false", "Dropdown press optimistically flipped the popup value");
		contextActions({ autoCompactionEnabled: false, autoCompactionPending: true });
		contextActions();
		check(auto.getAttribute("aria-pressed") === "true" && auto.textContent?.endsWith("On"), "Confirmed On did not update the popup after dropdown activation");
		pill.click();
		check(contextMenuItem("Auto-compaction: on").checkVisibility(), "Reopened session menu did not reflect the confirmed state");
	});
	run("manual compaction guards both placements and exposes only reported progress and outcomes", async () => {
		const pill = element(".context-pill");
		contextActions({ compacting: true });
		pill.click();
		const compact = element(compactAction);
		assertUnavailable(compact, "Compaction in progress");
		compact.click();
		pill.click();
		const blocked = contextMenuItem("Compact context");
		check(blocked.getAttribute("aria-disabled") === "true" && blocked.title.includes("Compaction in progress"), "Dropdown did not share the already-compacting guard");
		blocked.style.setProperty("--vscode-disabledForeground", "#7b7b7b");
		await blocked.updateComplete;
		const blockedSurface = blocked.shadowRoot?.querySelector(".base");
		check(blockedSurface && getComputedStyle(blockedSurface).color === "rgb(123, 123, 123)" && getComputedStyle(blockedSurface).cursor === "default", "The unavailable dropdown action still looks enabled");
		blocked.focus();
		check(document.activeElement === blocked && blocked.getAttribute("aria-description")?.includes("Compaction in progress"), "The unavailable dropdown action hides its explanation from keyboard focus");
		blocked.click();
		check(contextRequests("compact").length === 0, "Already-compacting chat accepted another compaction request");
		element<HTMLDetailsElement>(".session-menu").open = false;
		element(".session-menu").dispatchEvent(new Event("toggle"));
		contextActions();
		pill.click();
		compact.click(); compact.click();
		contextActions();
		compact.click();
		assertUnavailable(compact, "Compaction requested");
		check(JSON.stringify(contextRequests("compact")) === "[1]" && !document.querySelector(".compaction-summary, .compaction-active"), "Duplicate or pending presses dispatched extra work or fabricated progress");
		contextActions({ compactPending: true });
		send({ type: "error", message: "OMP refused manual compaction" });
		contextActions();
		includes(".transcript .notice", "OMP refused manual compaction");
		check(compact.getAttribute("aria-disabled") !== "true" && !document.querySelector(".compaction-summary"), "Failed request blocked retry or displayed a false completion");
		pill.click();
		contextMenuItem("Compact context").click();
		pill.click(); compact.click();
		check(JSON.stringify(contextRequests("compact")) === "[1,1]", "Dropdown activation and duplicate popup press did not result in exactly one retry");
		event({ type: "manual_compaction_start", mode: "handoff" });
		contextActions({ compactPending: true, compacting: true });
		assertUnavailable(compact, "Compaction in progress");
		includes(".transcript .compaction-active", "Compacting...");
		const result = { summary: "Reported context summary", tokensBefore: 100 };
		event({ type: "manual_compaction_end", result });
		contextActions();
		includes(".transcript .compaction-summary .divider-context", "Context compacted");
		check(!document.querySelector(".transcript .compaction-summary details"), "Completion fabricated a summary before OMP retained it");
		check(!element("#usage-details").hidden && compact.getAttribute("aria-disabled") !== "true", "Reported completion closed the popup or left the action pending");
		event({ type: "message_end", messageId: "retained-context", message: { role: "compactionSummary", ...result } });
		includes(".transcript .compaction-summary details", result.summary);
		check(document.querySelectorAll(".transcript .compaction-summary").length === 1, "Retained summary duplicated the provisional compaction boundary");
	});
	run("connection loss and conversation replacement do not carry pending or invented auto-compaction state", () => {
		contextActions();
		const pill = element(".context-pill");
		pill.click();
		const auto = element(autoAction);
		const compact = element(compactAction);
		auto.focus(); auto.click();
		contextActions({ autoCompactionPending: true });
		send({ type: "connection", connected: false });
		for (const action of [auto, compact]) {
			assertUnavailable(action, "reconnecting");
			action.click();
		}
		check(document.activeElement === auto && !element("#usage-details").hidden && auto.getAttribute("aria-pressed") !== "false", "Disconnect dismissed the popup or manufactured a successful toggle");
		send({ type: "connection", connected: true });
		assertUnavailable(compact, "Loading session");
		assertUnavailable(auto, "Loading session");
		init();
		assertUnavailable(compact, "Session command state unavailable");
		contextActions({ generation: 2, writable: false, autoCompactionEnabled: undefined });
		assertUnavailable(compact, "Session does not accept context changes");
		assertUnavailable(auto, "Session does not accept context changes");
		contextActions({ generation: 2, writable: false, hostUpgradeRequired: true });
		assertUnavailable(compact, "Upgrade Session Host");
		assertUnavailable(auto, "Upgrade Session Host");
		compact.click(); auto.click();
		send({ type: "meta", meta: { ...meta, id: currentId, permissionMode: "plan" } });
		contextActions({ generation: 2 }); // A queued writable snapshot cannot override a newer read-only lifecycle.
		assertUnavailable(compact, "read-only Plan mode");
		assertUnavailable(auto, "read-only Plan mode");
		compact.click(); auto.click();
		send({ type: "meta", meta: { ...meta, id: currentId } });
		contextActions({ generation: 2, autoCompactionEnabled: undefined });
		check(compact.getAttribute("aria-disabled") !== "true", "Unknown auto setting blocked unrelated manual compaction");
		assertUnavailable(auto, "Auto-compaction state unavailable");
		check(!auto.hasAttribute("aria-pressed") && auto.textContent === "Auto-compaction", "Unknown toggle state was presented as On or Off");
		auto.click();
		pill.click();
		const unknown = contextMenuItem("Auto-compaction: unavailable");
		check(unknown.getAttribute("aria-disabled") === "true", "Session menu offered to flip an unknown setting");
		unknown.click();
		check(JSON.stringify(contextRequests("toggleAutoCompact")) === "[1]" && contextRequests("compact").length === 0, "Unavailable controls dispatched a mutation");
		element<HTMLDetailsElement>(".session-menu").open = false;
		element(".session-menu").dispatchEvent(new Event("toggle"));
		pill.click();
		init([], { conversationId: `${currentId}-replacement` });
		check(element("#usage-details").hidden && document.activeElement === pill, "New conversation inherited the old usage dialog or stranded focus");
		contextActions({ generation: 3, autoCompactionEnabled: false });
		pill.click();
		check(auto.getAttribute("aria-pressed") === "false" && auto.getAttribute("aria-disabled") !== "true", "New conversation inherited pending or confirmed state from the old chat");
		auto.click();
		check(JSON.stringify(contextRequests("toggleAutoCompact")) === "[1,3]", "New activation did not target the replacement conversation generation");
	});
	for (const width of [390, 720]) run(`header prompt shortcut and Context actions remain usable at ${width} px in every editor theme`, async () => {
		await shortChat(async (doc, sendToChat) => {
			sendToChat({ type: "meta", meta: { ...meta, id: currentId, title: "A long synthetic session title ".repeat(4), cwd: `/workspace/${"feature-directory/".repeat(12)}` } });
			sendToChat({ type: "event", ev: { type: "message_end", messageId: "sent-prompt", message: { role: "user", content: "An authored prompt" } } });
			sendToChat({ type: "contextActions", state: liveContextActions });
			const jump = element<HTMLButtonElement>(".jump-last-prompt", doc);
			const title = element(".title", jump);
			const cwd = element(".cwd", jump);
			const dashboard = element<VscodeButton>('.header-actions [title="Usage Dashboard"]', doc);
			await dashboard.updateComplete;
			const outside = [element(".dot", doc), element(".header-actions", doc)];
			const pill = element(".context-pill", doc);
			const popup = element("#usage-details", doc);
			const compact = element(compactAction, doc);
			const auto = element(autoAction, doc);
			const wnd = doc.defaultView!;
			for (const theme of vscodeThemes) {
				applyTheme(doc, theme);
				doc.documentElement.style.setProperty("--vscode-focusBorder", theme.colors.selectedFg);
				check(jump.localName === "button" && !jump.disabled && title.clientWidth > 0 && cwd.clientWidth > 0 && title.scrollWidth > title.clientWidth && cwd.scrollWidth > cwd.clientWidth, `${theme.name}: title/path are missing, not truncated, or not a native button`);
				const bounds = jump.getBoundingClientRect();
				check(bounds.left >= 0 && bounds.right <= wnd.innerWidth && outside.every(control => {
					const other = control.getBoundingClientRect();
					return bounds.right <= other.left || other.right <= bounds.left || bounds.bottom <= other.top || other.bottom <= bounds.top;
				}), `${theme.name}: prompt shortcut overlaps the status dot, header actions or viewport edge`);
				dashboard.focus();
				await browserStep("keyboard-shift-tab");
				check(doc.activeElement === jump && wnd.getComputedStyle(jump).outlineWidth === "2px", `${theme.name}: the shortcut did not show a visible keyboard focus ring`);
				pill.click();
				const popupBounds = popup.getBoundingClientRect();
				check(popupBounds.left >= 0 && popupBounds.right <= wnd.innerWidth && popupBounds.top >= 0 && popupBounds.bottom <= wnd.innerHeight, `${theme.name}: Usage details does not fit the narrow panel`);
				for (const action of [compact, auto]) {
					await browserStep("keyboard-tab");
					const actionBounds = action.getBoundingClientRect();
					check(doc.activeElement === action && wnd.getComputedStyle(action).outlineWidth === "2px" && actionBounds.left >= popupBounds.left && actionBounds.right <= popupBounds.right, `${theme.name}: ${action.textContent} clips or lacks visible keyboard focus`);
				}
				pill.click();
			}
		}, 380, width);
	});
	run("the context pill background fills proportionally and clears when usage is unavailable", () => {
		const pill = element(".context-pill");
		for (const [percent, shown, clip] of [
			[0, "0.0%", "inset(0px 100% 0px 0px)"],
			[23.3475, "23.3%", "inset(0px 76.6525% 0px 0px)"],
			[105, "105.0%", "inset(0px 0% 0px 0px)"],
			[undefined, "—", "inset(0px 100% 0px 0px)"],
		] as const) {
			send({ type: "state", state: { ...baseState, contextUsage: percent === undefined ? undefined : { percent, tokens: percent * 10, contextWindow: 1000 } } });
			includes(".context-pill", `Context: ${shown}`);
			const paint = getComputedStyle(pill, "::before");
			check(paint.clipPath === clip && paint.backgroundImage === "linear-gradient(to right, rgb(77, 170, 252), rgb(241, 76, 76))" && Number(paint.opacity) > 0 && Number(paint.opacity) < 1,
				`Context ${shown} should paint a translucent gradient behind the label, clipped to ${clip}; got ${paint.backgroundImage} / ${paint.clipPath}`);
			check(!pill.querySelector(".meter")?.checkVisibility(), "The pill still displays a separate left-hand meter");
		}
	});
	for (const usage of [undefined, { percent: 0, tokens: 0, contextWindow: 1000 }, { percent: 105, tokens: 1050, contextWindow: 1000 }]) {
		run(`context details retain ${usage === undefined ? "unavailable usage" : usage.tokens === 0 ? "known zero" : "overfull usage with zero remaining"}`, () => {
			send({ type: "state", state: { ...baseState, contextUsage: usage } });
			const pill = element(".context-pill");
			const tooltip = element("#usage-details");
			pill.click();
			check(!tooltip.hidden && tooltip.getClientRects().length > 0, "Context details are not actually visible after activation");
			const values = [...tooltip.querySelectorAll('[data-usage-section="context"] dd')].map(value => value.textContent);
			if (usage === undefined) {
				check(values.length === 0 && !!tooltip.querySelector("p")?.textContent?.trim(), "Unavailable usage must explain missing data rather than inventing counts");
				includes(".context-pill", "—");
			} else {
				check(JSON.stringify(values) === JSON.stringify([usage.tokens.toLocaleString(), usage.contextWindow.toLocaleString(), Math.max(0, usage.contextWindow - usage.tokens).toLocaleString(), `${usage.percent.toFixed(1)}%`]), "Context details changed known zero or displayed negative remaining capacity");
			}
			pill.click();
		});
	}
	run("response accounting renders host latest and retained session totals independently of history pagination", async () => {
		const latest = { input: 1000, output: 250, cacheRead: 8000, cacheWrite: 1000, cacheReadPercent: 80, cacheWritePercent: 10, cacheSavingsPercent: 69.5 };
		const totals = { input: 3000, output: 1000, cacheRead: 15000, cacheWrite: 2000, cacheReadPercent: 75, cacheWritePercent: 10, cacheSavingsPercent: 65 };
		const summary = { coverage: "complete", unavailableFiles: 0, responseCount: 400, missingUsageResponses: 0, latest, totals };
		const messages = Array.from({ length: 162 }, (_, index) => ({ messageId: `accounting-${index}`, role: index % 2 === 0 ? "user" : "assistant", content: [{ type: "text", text: `Response ${index}` }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }));
		// First snapshot of this conversation exercises tail pagination; a refresh preserves already-visible history.
		init([], { messages, state: { ...baseState, contextUsage: { percent: 25.125, tokens: 250, contextWindow: 1000 }, responseUsage: summary } });
		const pill = element(".context-pill");
		pill.click();
		const tooltip = element("#usage-details");
		check(tooltip.getClientRects().length > 0 && !tooltip.hidden, "Response sections are not actually visible");
		const values = (section: string) => [...tooltip.querySelectorAll(`[data-usage-section="${section}"] dd`)].map(value => value.textContent);
		check(JSON.stringify([...tooltip.querySelectorAll("section > strong")].map(value => value.textContent)) === JSON.stringify(["Current context", "Latest root response", "Root response totals", "Estimated session cost"]), "Accounting scopes are not separated");
		check(JSON.stringify(values("latest")) === JSON.stringify([1000, 250, 8000, 1000].map(value => value.toLocaleString()).concat(["80.0%", "10.0%", "69.5%"])), "Latest response did not render supplied token categories and one-decimal percentages");
		const expectedSession = [400, 0, 3000, 1000, 15000, 2000].map(value => value.toLocaleString()).concat(["75.0%", "10.0%", "65.0%"]);
		check(JSON.stringify(values("session")) === JSON.stringify(expectedSession), "Root response totals were replaced with displayed-message or current context usage");
		check(element(".earlier-btn").textContent?.includes("2 earlier messages") && text(".transcript").includes("Response 161") && !document.querySelector('[data-row-key="root:accounting-1"]'), "Initial history did not mount its bounded tail");
		element<VscodeButton>(".earlier-btn").click(); await updated();
		element(".transcript").dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }));
		flush();
		element(".usage-details-content").focus();
		check(element('[data-row-key="root:accounting-1"]').textContent?.includes("Response 1") && !document.querySelector(".earlier-btn"), "History pagination did not make the retained evidence reachable");
		check(JSON.stringify(values("session")) === JSON.stringify(expectedSession), "Loading earlier history changed host response accounting");
		send({ type: "meta", meta: { ...meta, id: currentId, cost: 999 } });
		check(JSON.stringify(values("session")) === JSON.stringify(expectedSession), "Whole-session cost replaced root response accounting");
		includes('[data-usage-section="cost"]', "$999.00");
		check(tooltip.querySelector('[data-usage-section="session"]')?.textContent?.includes("Excludes subagents and model_usage side calls"), "Root response summary lost its exclusion scope");
		send({ type: "state", state: { ...baseState, responseUsage: { coverage: "complete", unavailableFiles: 0, responseCount: 401, missingUsageResponses: 0, latest: { ...latest, input: 2000, cacheSavingsPercent: -12.345 }, totals: { ...totals, input: 5000, cacheSavingsPercent: 50.125 } } } });
		check(document.activeElement === element(".usage-details-content") && !tooltip.hidden, "Accounting update lost scroll-region focus or hid details");
		check(values("latest")[0] === (2000).toLocaleString() && values("latest").at(-1) === "-12.3%", "Latest host update or negative cache savings was not rendered");
		check(values("session")[0] === "401" && values("session")[2] === (5000).toLocaleString() && values("session").at(-1) === "50.1%", "Session host update did not replace the rendered summary");
		const bounds = tooltip.getBoundingClientRect();
		check(bounds.left >= 0 && bounds.top >= 0 && bounds.right <= window.innerWidth && bounds.bottom <= window.innerHeight && getComputedStyle(element(".usage-details-content")).overflowY === "auto", "Expanded response details are not scrollable within the viewport");
		element(".context-pill").click();
	}, false);
	run("response accounting distinguishes absent summary, missing latest usage and incomplete field coverage", () => {
		const pill = element(".context-pill");
		pill.click();
		const tooltip = element("#usage-details");
		check(tooltip.textContent?.includes("Response accounting unavailable") && !tooltip.querySelector('[data-usage-section="latest"] dd'), "Absent accounting invented per-response details");
		const known = { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0, cacheReadPercent: 0, cacheWritePercent: 0, cacheSavingsPercent: 0 };
		send({ type: "state", state: { ...baseState, responseUsage: { coverage: "complete", unavailableFiles: 0, responseCount: 1, missingUsageResponses: 0, latest: known, totals: known } } });
		check(tooltip.querySelector('[data-usage-section="latest"] dd')?.textContent === (1000).toLocaleString(), "Known latest response did not render");
		const unknown = { input: null, output: null, cacheRead: null, cacheWrite: null, cacheReadPercent: null, cacheWritePercent: null, cacheSavingsPercent: null };
		for (const latest of [undefined, unknown]) {
			send({ type: "state", state: { ...baseState, responseUsage: { coverage: "complete", unavailableFiles: 0, responseCount: 2, missingUsageResponses: 1, latest, totals: { ...unknown, output: 250 } } } });
			check([...tooltip.querySelectorAll('[data-usage-section="latest"] dd')].every(value => value.textContent === "—") && tooltip.querySelectorAll('[data-usage-section="latest"] dd').length === 7, "Missing latest usage reused older known usage or fabricated zero");
			const session = [...tooltip.querySelectorAll('[data-usage-section="session"] dd')].map(value => value.textContent);
			check(JSON.stringify(session) === JSON.stringify(["2", "1", "—", "250", "—", "—", "—", "—", "—"]) && tooltip.textContent?.includes("Incomplete coverage"), "Missing coverage or available per-field totals were lost");
		}
		const partial = { ...known, cacheWrite: null, cacheReadPercent: null, cacheWritePercent: null, cacheSavingsPercent: null };
		send({ type: "state", state: { ...baseState, responseUsage: { coverage: "complete", unavailableFiles: 0, responseCount: 2, missingUsageResponses: 1, latest: partial, totals: partial } } });
		check(JSON.stringify([...tooltip.querySelectorAll('[data-usage-section="latest"] dd')].map(value => value.textContent)) === JSON.stringify([(1000).toLocaleString(), "0", "0", "—", "—", "—", "—"]), "Incomplete latest usage discarded known fields or invented dependent percentages");
		pill.click();
	});
	for (const [name, usage, expected] of [
		["known zero with no input denominator", { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheReadPercent: null, cacheWritePercent: null, cacheSavingsPercent: null }, ["0", "0", "0", "0", "—", "—", "—"]],
		["uncached input with zero cache shares and savings", { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0, cacheReadPercent: 0, cacheWritePercent: 0, cacheSavingsPercent: 0 }, [(1000).toLocaleString(), "0", "0", "0", "0.0%", "0.0%", "0.0%"]],
		["known tokens with missing pricing", { input: 1000, output: 250, cacheRead: 8000, cacheWrite: 1000, cacheReadPercent: 80, cacheWritePercent: 10, cacheSavingsPercent: null }, [1000, 250, 8000, 1000].map(value => value.toLocaleString()).concat(["80.0%", "10.0%", "—"])],
		["fractional cache shares and net write premium", { input: 1, output: 0, cacheRead: 1, cacheWrite: 7, cacheReadPercent: 100 / 9, cacheWritePercent: 700 / 9, cacheSavingsPercent: -9.444444 }, ["1", "0", "1", "7", "11.1%", "77.8%", "-9.4%"]],
	] as const) {
		run(`response accounting preserves ${name}`, () => {
			send({ type: "state", state: { ...baseState, responseUsage: { coverage: "complete", unavailableFiles: 0, responseCount: 1, missingUsageResponses: 0, latest: usage, totals: usage } } });
			const pill = element(".context-pill"); pill.click();
			const tooltip = element("#usage-details");
			check(!tooltip.hidden && tooltip.getClientRects().length > 0, "Accounting fixture is not actually visible");
			const latest = [...tooltip.querySelectorAll('[data-usage-section="latest"] dd')].map(value => value.textContent);
			const session = [...tooltip.querySelectorAll('[data-usage-section="session"] dd')].map(value => value.textContent);
			check(JSON.stringify(latest) === JSON.stringify(expected) && JSON.stringify(session) === JSON.stringify(["1", "0", ...expected]), "Rendered accounting changed known zeros, nulls or one-decimal percentage precision");
			pill.click();
		});
	}
	run("empty response accounting has no invented latest response", () => {
		const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheReadPercent: null, cacheWritePercent: null, cacheSavingsPercent: null };
		send({ type: "state", state: { ...baseState, responseUsage: { coverage: "complete", unavailableFiles: 0, responseCount: 0, missingUsageResponses: 0, totals } } });
		const pill = element(".context-pill"); pill.click();
		const latest = element('[data-usage-section="latest"]');
		check(!latest.querySelector("dd") && latest.textContent?.includes("No root assistant responses yet"), "Empty response accounting invented latest token counts");
		pill.click();
	});
	run("missing transcript coverage shows observed counts and unavailable accounting without losing context or recovery", () => {
		const known = { input: 1000, output: 250, cacheRead: 8000, cacheWrite: 1000, cacheReadPercent: 80, cacheWritePercent: 10, cacheSavingsPercent: 69.5 };
		const unknown = { input: null, output: null, cacheRead: null, cacheWrite: null, cacheReadPercent: null, cacheWritePercent: null, cacheSavingsPercent: null };
		const contextUsage = { percent: 25.125, tokens: 250, contextWindow: 1000 };
		const pill = element(".context-pill");
		pill.click();
		const tooltip = element("#usage-details");
		for (const [coverage, responseCount, missingUsageResponses] of [["partial", 3, 1], ["unavailable", 0, 0]] as const) {
			send({ type: "state", state: { ...baseState, contextUsage, responseUsage: { coverage, unavailableFiles: 1, responseCount, missingUsageResponses, totals: unknown } } });
			check(document.activeElement === element(".usage-details-content") && !tooltip.hidden && tooltip.getClientRects().length > 0, "Incomplete coverage lost the focused visible details");
			const values = (section: string) => [...tooltip.querySelectorAll(`[data-usage-section="${section}"] dd`)].map(value => value.textContent);
			check(JSON.stringify(values("context")) === JSON.stringify(["250", (1000).toLocaleString(), "750", "25.1%"]), "Missing transcripts erased known context occupancy");
			check(JSON.stringify(values("latest")) === JSON.stringify(Array(7).fill("—")), "Missing transcripts fabricated a latest response");
			check(JSON.stringify(values("session")) === JSON.stringify([String(responseCount), String(missingUsageResponses), ...Array(7).fill("—")]), "Missing transcripts rendered known-zero or readable-subset aggregates");
			check(tooltip.textContent?.includes(`Transcript coverage ${coverage}: 1`) && tooltip.textContent.includes("missing or unreadable") && tooltip.textContent.includes("observed lower bounds") && tooltip.textContent.includes("Accounting recovers"), "Missing transcript coverage lacks an explicit explanation and recovery guidance");
			check(tooltip.querySelector('[data-usage-section="session"] dt')?.textContent === "Observed responses" && tooltip.textContent?.includes("Observed missing usage"), "Readable response counts are mislabeled as complete");
			check(!tooltip.textContent?.includes("No root assistant responses yet"), "Unreadable transcripts were mistaken for an empty session");
		}
		pill.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		check(tooltip.hidden && document.activeElement === pill, "Incomplete coverage broke Escape dismissal");
		send({ type: "state", state: { ...baseState, contextUsage, responseUsage: { coverage: "complete", unavailableFiles: 0, responseCount: 4, missingUsageResponses: 0, latest: known, totals: known } } });
		check(tooltip.hidden && document.activeElement === pill, "Recovery reopened Escape-dismissed details");
		pill.click();
		check(!tooltip.hidden && tooltip.querySelector('[data-usage-section="latest"] dd')?.textContent === (1000).toLocaleString(), "Restored transcript coverage did not restore latest accounting");
		check(tooltip.querySelector('[data-usage-section="session"] dt')?.textContent === "Responses" && tooltip.textContent?.includes("69.5%") && !tooltip.textContent.includes("observed lower bounds"), "Recovery retained lower-bound labels or lost decimal formatting");
		pill.click();
	});
	run("model row selection uses visible current and override markers independently of setting defaults", async () => {
		const rootStyle = document.documentElement.style.cssText;
		try {
			for (const [model, overridden] of [[undefined, false], [{ provider: "test", id: "original" }, false], [{ provider: "test", id: "other" }, true], [{ provider: "other", id: "original" }, true], [{ provider: "test", id: "original" }, false], [undefined, false]] as const) {
				send({ type: "chatConfig", toolCardsCollapsed: true, sendWhileBusy: "steer", settingDefaults: model ? { model } : {} });
				await updated();
				const shell = element(".model-setting");
				check(shell.dataset.overridden === String(overridden), "Model override did not compare the complete known identity");
				const highlighted = getComputedStyle(element(".model-setting .setting-value")).color !== getComputedStyle(element(".thinking-setting .setting-value")).color;
				check(highlighted === overridden, "Model highlight did not follow the configured default");
				check(element<VscodeButton>(".model-setting .model-btn").title.includes(`Default: ${model ? `${model.provider}/${model.id}` : "unknown"}`), "Model default is missing from the button description");
				check(element(".model-setting .model-btn").hasAttribute("aria-description") === overridden, "Model override description did not follow the configured default");
			}
				send({ type: "models", models: [{ provider: "test", id: "original", name: "Selected model" }, { provider: "other", id: "original", name: "Favorite" }], levels: [], starred: ["other/original"] });
				element<VscodeButton>(".model-setting .model-btn").click();
				await updated();
				const current = element<VscodeButton>(".picker .pick.current");
				const selectedLabel = element(".picker .pick.current .model-summary");
				check(current.textContent?.includes("Selected model") && current.getAttribute("role") === "menuitemradio" && current.getAttribute("aria-checked") === "true", "Current model lost its independent accessible selection");
				check(getComputedStyle(element(".picker .pick.current .model-choice")).color === getComputedStyle(selectedLabel).color, "Current model choice text does not use its selected foreground");
				check(getComputedStyle(selectedLabel, "::after").content.includes("Current"), "Current model row lacks its visible marker");
				check(element(".picker .star.on").parentElement !== current.parentElement && document.querySelectorAll(".picker .pick.current").length === 1, "Favorite or same id from another provider was marked current");
				document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
			} finally {
				document.documentElement.style.cssText = rootStyle;
			}
		});
	run("thinking and acknowledged mode compare independent defaults while preserving readable text", async () => {
		const rootStyle = document.documentElement.style.cssText;
		const bodyClass = document.body.className;
		const probe = document.createElement("span");
		document.body.append(probe);
		try {
			document.documentElement.style.setProperty("--vscode-charts-orange", "rgb(220, 130, 50)");
			document.documentElement.style.setProperty("--vscode-foreground", "rgb(210, 210, 210)");
			document.documentElement.style.setProperty("--vscode-editor-foreground", "rgb(200, 200, 200)");
			document.documentElement.style.setProperty("--vscode-descriptionForeground", "rgb(140, 140, 140)");
			document.documentElement.style.removeProperty("--vscode-contrastBorder");
			const defaults = (settingDefaults: Record<string, unknown>): void => send({ type: "chatConfig", toolCardsCollapsed: true, sendWhileBusy: "steer", settingDefaults });
			const thinking = (level: string): void => send({ type: "state", state: { ...baseState, model: { provider: "test", id: "without-catalogue-default" }, thinkingLevel: level, effectiveThinkingLevel: "high", resolvedThinkingLevel: "high" } });
			const mode = (permissionMode: string, status = "ready"): void => send({ type: "meta", meta: { ...meta, id: currentId, permissionMode, permissionState: { status } } });
			async function pill(name: "thinking" | "mode", overridden: boolean, hc = false): Promise<void> {
				await updated();
				const shell = element(`.${name}-setting`);
				check(shell.dataset.overridden === String(overridden), `${name} has incorrect override state`);
				const value = shell.querySelector<HTMLElement>(".setting-value");
				if (value) {
					probe.style.color = overridden ? "var(--vscode-charts-orange)" : "var(--vscode-editor-foreground)";
					const actual = getComputedStyle(value).color;
					const expected = getComputedStyle(probe).color;
					if (overridden && document.body.classList.contains("vscode-high-contrast-light")) {
						check(actual !== expected && actual !== getComputedStyle(shell.querySelector(".setting-content")!).color, `${name} needs a distinct light-theme accent`);
					} else check(actual === expected, `${name} value color: expected ${expected}, got ${actual} (overridden=${overridden}, theme=${document.body.className})`);
				}
				probe.style.borderColor = overridden ? hc ? "var(--vscode-contrastBorder)" : "color-mix(in srgb, var(--vscode-charts-orange) 45%, transparent)" : "var(--footer-pill-border)";
				// The probe is outside the footer, so copy its scoped neutral token.
				if (!overridden) probe.style.borderColor = getComputedStyle(element(".footer")).getPropertyValue("--footer-pill-border");
				const actualBorder = getComputedStyle(shell).borderTopColor;
				const expectedBorder = getComputedStyle(probe).borderTopColor;
				check(actualBorder === expectedBorder, `${name} outline: expected ${expectedBorder}, got ${actualBorder} (overridden=${overridden}, theme=${document.body.className})`);
			}
			defaults({ thinkingLevel: "high", permissionMode: "edits" });
			thinking("high"); mode("edits");
			await pill("thinking", false); await pill("mode", false);
			thinking("off");
			await pill("thinking", true); await pill("mode", false);
			includes(".thinking-setting", "off");
			thinking("high"); mode("ask");
			await pill("thinking", false); await pill("mode", true);
			thinking("low");
			await pill("thinking", true); await pill("mode", true);
			document.documentElement.style.setProperty("--vscode-contrastBorder", "rgb(90, 90, 90)");
			for (const cls of ["vscode-high-contrast", "vscode-high-contrast-light"]) {
				document.body.className = cls;
				await pill("thinking", true, true); await pill("mode", true, true);
			}
			document.documentElement.style.removeProperty("--vscode-contrastBorder");
			document.body.className = bodyClass;
			thinking("high"); mode("edits");
			await pill("thinking", false); await pill("mode", false);
			element(".mode-btn").click(); await updated();
			const auto = [...document.querySelectorAll<VscodeButton>(".mode-menu vscode-button")].find(button => button.textContent?.includes("Auto"));
			check(auto, "Missing Auto mode choice"); auto.click();
			check(posts.at(-1)?.type === "setMode" && posts.at(-1)?.mode === "auto", "Mode choice did not request native change");
			await pill("mode", false);
			mode("auto"); await pill("mode", true);
			for (const status of ["pending", "error"]) { mode("auto", status); await pill("mode", false); }
			mode("auto"); thinking("off");
			defaults({ thinkingLevel: "off" });
			await pill("thinking", false); await pill("mode", false);
			defaults({ permissionMode: "edits" });
			await pill("thinking", false); await pill("mode", true);
			defaults({});
			await pill("thinking", false); await pill("mode", false);
			probe.style.color = "var(--vscode-editor-foreground)";
			check(getComputedStyle(element(".model-setting .setting-value")).color === getComputedStyle(probe).color, "Model value was recolored");
		} finally {
			probe.remove();
			document.documentElement.style.cssText = rootStyle;
			document.body.className = bodyClass;
		}
	});
	for (const { name, body, initialize } of cases) {
		try {
			currentId = `event-case-${++caseNumber}`;
			errors.length = 0;
			send({ type: "meta", meta: { ...meta, id: currentId, status: "stopped" } });
			if (initialize) init();
			await updated();
			posts.length = 0;
			check(errors.length === 0, `Initialization errors: ${errors.join("; ")}`);
			await body();
			await updated();
			check(errors.length === 0, `Production errors: ${errors.join("; ")}`);
			results.push({ name });
		} catch (error) {
			results.push({ name, error: error instanceof Error ? error.stack : String(error) });
		}
	}
	document.getElementById("test-result")!.textContent = encodeURIComponent(JSON.stringify(results));
}

test("root operational events and non-dialog extension UI reach production browser consumers", async t => {
	const executable = chromium();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-events-dom-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const { build } = createRequire(import.meta.url)("esbuild") as typeof Esbuild;
	copyBrowserWebview(dir);
	fs.copyFileSync(path.resolve("src/webview/style.css"), path.join(dir, "webview.css"));
	fs.copyFileSync(path.resolve("docs/images/pilot-banner.svg"), path.join(dir, "pilot-banner.svg"));
	await build({
		stdin: {
			contents: [
				'import { createSpinner } from "./src/webview/spinner";',
				`(${browserAssertions.toString()})(createSpinner).catch(error => {`,
				'  document.getElementById("test-result").textContent = encodeURIComponent(JSON.stringify([{ name: "Browser fixture", error: error?.stack || String(error) }]));',
				"});",
				"",
			].join("\n"),
			resolveDir: process.cwd(),
		},
		outfile: path.join(dir, "assertions.js"), bundle: true, platform: "browser", target: "es2022", format: "iife", logLevel: "silent",
	});
	const html = [
		"<!doctype html>",
		'<meta charset="utf-8">',
		'<link rel="stylesheet" href="webview.css">',
		"<style>:root { --vscode-charts-purple: #bf9aff; --vscode-charts-orange: #bf6d28; --vscode-charts-blue: #4daafc; --vscode-charts-red: #f14c4c; --vscode-testing-iconPassed: #40a060; --vscode-panel-border: #777; --vscode-textLink-foreground: #478bce; --vscode-focusBorder: #61a7f0; }</style>",
		'<body data-empty-banner="pilot-banner.svg" data-pilot-version="1.2.3">',
		'<div id="app"></div><pre id="test-result">PENDING</pre>',
		"<script>",
		"window.testErrors = []; window.testPosts = []; window.testSavedState = undefined;",
		"window.addEventListener('error', event => window.testErrors.push(event.error?.stack || `${event.message} (${event.filename}:${event.lineno}:${event.colno})`));",
		"window.addEventListener('unhandledrejection', event => window.testErrors.push(event.reason?.stack || String(event.reason)));",
		"window.acquireVsCodeApi = () => ({ postMessage(message) { window.testPosts.push(message); }, getState() { return window.testSavedState; }, setState(value) { window.testSavedState = value; } });",
		"window.testFrames = new Map(); let frameId = 0;",
		"window.testNativeRequestAnimationFrame = window.requestAnimationFrame.bind(window);",
		"window.requestAnimationFrame = callback => { const id = ++frameId; window.testFrames.set(id, callback); return id; };",
		"window.cancelAnimationFrame = id => window.testFrames.delete(id);",
		"</script>",
		'<script src="webview.js"></script>',
		'<script src="assertions.js"></script>',
		"</body>",
		"",
	].join("\n");
	const file = path.join(dir, "index.html");
	fs.writeFileSync(file, html);
	const page = pathToFileURL(file).href;
	const profile = path.join(dir, "profile");
	const steps: BrowserStep[] = [
		["welcome-end", "Input.dispatchKeyEvent", { type: "keyDown", key: "End", code: "End", windowsVirtualKeyCode: 35 }],
		["welcome-home", "Input.dispatchKeyEvent", { type: "keyDown", key: "Home", code: "Home", windowsVirtualKeyCode: 36 }],
		["keyboard-enter", "Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }],
		["keyboard-arrow-down", "Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 }],
		["keyboard-arrow-up", "Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 }],
		["keyboard-escape", "Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }],
		["keyboard-tab", "Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 }],
		["keyboard-space", "Input.dispatchKeyEvent", { type: "keyDown", key: " ", code: "Space", windowsVirtualKeyCode: 32 }],
		["keyboard-shift-tab", "Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers: 8 }],
	];
	const controller = new AbortController();
	const encodedResult = readBrowserResult(executable, page, profile, "#test-result", { args: ["--allow-file-access-from-files"] }).finally(() => controller.abort());
	const drive = driveBrowser(page, profile, steps, controller.signal).catch(error => { if (!controller.signal.aborted) throw error; });
	const [encoded] = await Promise.all([encodedResult, drive]);
	const results = JSON.parse(decodeURIComponent(encoded)) as Array<{ name: string; error?: string }>;
	assert.ok(results.length > 0, "Browser returned no behavioral cases");
	for (const result of results) {
		await t.test(result.name, () => assert.equal(result.error, undefined, result.error));
	}
});
