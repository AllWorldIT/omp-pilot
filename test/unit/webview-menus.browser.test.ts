// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Requires Chromium: TEST_FILTER=webview-menus.browser npm run test:unit
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type { VscodeButton, VscodeTextarea, VscodeTextfield } from "@vscode-elements/elements";
import type { OmpFrame, SessionMeta } from "../../src/shared/protocol";
import type { ContextActionsState, FromWebview, PanelCommand, SlimState, ToWebview } from "../../src/shared/webview";
import { copyBrowserWebview, driveBrowser, readBrowserResult, type BrowserStep } from "../browser-result";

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
	assert.ok(executable, "Chromium is required for chat menu coverage; set CHROMIUM_BIN.");
	return executable;
}


async function browserAssertions(scenario: string | null): Promise<void> {
	const result = document.getElementById("test-result")!;
	try {
		const posts = Reflect.get(window, "testPosts") as FromWebview[];
		const frames = Reflect.get(window, "testFrames") as Map<number, FrameRequestCallback>;
		function check(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(message); }
		function element<T extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document): T {
			const found = root.querySelector<T>(selector);
			check(found, `Missing ${selector}`);
			return found;
		}
		function visible(node: HTMLElement | null): boolean { return node?.checkVisibility({ visibilityProperty: true }) ?? false; }
		function active(): Element | null { return document.activeElement; }
		function fullyVisible(control: HTMLElement, clip?: HTMLElement): void {
			const bounds = control.getBoundingClientRect();
			const limits = clip?.getBoundingClientRect();
			check(visible(control) && bounds.width > 0 && bounds.height > 0
				&& bounds.left >= Math.max(0, limits?.left ?? 0) - 1 && bounds.top >= Math.max(0, limits?.top ?? 0) - 1
				&& bounds.right <= Math.min(innerWidth, limits?.right ?? innerWidth) + 1 && bounds.bottom <= Math.min(innerHeight, limits?.bottom ?? innerHeight) + 1,
			`${control.getAttribute("aria-label") ?? control.textContent} was clipped at ${innerWidth}×${innerHeight}`);
		}
		function browserStep(step: string): Promise<void> {
			const { promise, resolve } = Promise.withResolvers<void>();
			document.addEventListener("test-browser-step", () => resolve(), { once: true });
			document.documentElement.dataset.browserStep = step;
			return promise;
		}
		function flush(): void {
			while (frames.size) {
				const callbacks = [...frames.values()];
				frames.clear();
				for (const callback of callbacks) callback(performance.now());
			}
		}
		async function updated(): Promise<void> {
			// Message-driven menu refills can enqueue new Elements before they commit.
			await Promise.resolve();
			await Promise.all([...document.querySelectorAll<VscodeButton | VscodeTextarea | VscodeTextfield>("vscode-button, vscode-textarea, vscode-textfield")].map(control => control.updateComplete));
			await Promise.resolve();
			flush();
		}
		function send(data: ToWebview): void {
			// The VS Code postMessage boundary delivers a separate payload on each receipt.
			window.dispatchEvent(new MessageEvent("message", { data: structuredClone(data) }));
			flush();
		}
		function event(ev: OmpFrame): void { send({ type: "event", ev }); }
		function expectPosts(...expected: FromWebview[]): void {
			const actual = posts.splice(0);
			check(JSON.stringify(actual) === JSON.stringify(expected), `Expected messages ${JSON.stringify(expected)}; received ${JSON.stringify(actual)}`);
		}
		function press(target: HTMLElement, key: string, modifiers: KeyboardEventInit = {}): KeyboardEvent {
			const event = new KeyboardEvent("keydown", { key, bubbles: true, composed: true, cancelable: true, ...modifiers });
			target.dispatchEvent(event);
			return event;
		}
		function mouseDown(target: HTMLElement): void {
			target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, composed: true, cancelable: true }));
		}
		function click(target: HTMLElement): void {
			check(visible(target) && !(target as VscodeButton).disabled, `Control is not available: ${target.getAttribute("aria-label") ?? target.textContent}`);
			target.click();
		}
		function menuItem(label: string, root: ParentNode = document): VscodeButton | undefined {
			return [...root.querySelectorAll<VscodeButton>('.menu [role="menuitem"]')].find(button => button.querySelector(":scope > span")?.textContent === label);
		}
		function choose(label: string): void {
			const item = menuItem(label);
			check(item, `Menu does not offer ${label}`);
			click(item);
		}
		async function openActions(keyboard = false): Promise<void> {
			const disclosure = element<HTMLDetailsElement>(".session-menu");
			check(!disclosure.open, "Previous menu action left Session actions open");
			const { promise: opened, resolve } = Promise.withResolvers<void>();
			disclosure.addEventListener("toggle", () => resolve(), { once: true });
			const summary = element('summary[aria-label="Session actions"]', disclosure);
			if (keyboard) {
				summary.focus();
				check(active() === summary && document.hasFocus(), "The browser did not focus the Session summary before Enter");
				await browserStep("enter-session");
				check(disclosure.open, "Enter did not open the focused Session summary");
			} else click(summary);
			await opened;
			await updated();
			check(disclosure.open && visible(disclosure.querySelector('[role="menu"]')), "Click did not open the Session actions menu");
		}
		function menuClosed(): void {
			check(!element<HTMLDetailsElement>(".session-menu").open && ![...document.querySelectorAll<HTMLElement>('[role="menu"]')].some(visible), "A menu remained visible");
		}
		async function command(label: string, name: PanelCommand): Promise<void> {
			await openActions();
			choose(label);
			menuClosed();
			expectPosts(name === "compact" || name === "toggleAutoCompact"
				? { type: "command", name, contextGeneration: context.generation }
				: { type: "command", name });
		}
		function setField(field: VscodeTextarea | VscodeTextfield, value: string, caret = value.length): void {
			field.focus();
			field.wrappedElement.value = value;
			field.wrappedElement.setSelectionRange(caret, caret);
			field.wrappedElement.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true }));
		}

		const context = { sessionId: "chat-menu-session", generation: 1 };
		const meta: SessionMeta = {
			id: context.sessionId, cwd: "/project", title: "Menu interactions", status: "idle", pid: 1, socket: "",
			createdAt: 0, updatedAt: 0, changedFiles: 0, permissionMode: "ask", permissionState: { status: "ready", revision: 1 },
		};
		const original = { provider: "primary", id: "shared", name: "Original" };
		const state: SlimState = { model: original, isStreaming: false, fastModeEnabled: false };
		const contextActions: ContextActionsState = {
			generation: context.generation, writable: true, compacting: false,
			compactPending: false, autoCompactionPending: false, autoCompactionEnabled: true,
		};
		const promptText = "Compare the second result.\n\nKeep the exact text.";
		const restoredDraft = "Keep this draft.\n  The spacing matters. ";
		const otherSession = { id: "other-chat-session", draft: "Keep the other session's draft." };
		if (scenario === "starter-replacement") {
			Reflect.set(window, "testState", { composerDrafts: {
				[context.sessionId]: { text: restoredDraft },
				[otherSession.id]: { text: otherSession.draft },
			} });
		}
		const messages = scenario === "prompt-actions" ? [
			{ role: "user", messageId: "first", content: "First prompt" },
			{ role: "user", messageId: "second", content: promptText },
			{ role: "user", messageId: "agent", content: "Agent-authored prompt", attribution: "agent" },
		] : [];
		if (scenario === "picker-layout") await browserStep("short-sidebar");
		if (scenario === "popup-layout") await browserStep("popup-viewport");
		send({ type: "composerContext", context });
		send({
			type: "init", meta, state, messages, conversationId: context.sessionId, connected: true, home: "/home/test",
			commands: [{ name: "inspect", aliases: ["inspect-short"] }, { name: "p:summary" }],
			inflight: null, runningTools: [], pendingUi: [], presentation: { statuses: {}, widgets: {} },
			subagents: [], changes: [], diffGeneration: 0, inlineDiffSources: [], queue: null,
		});
		send({ type: "contextActions", state: contextActions });
		await updated();
		posts.length = 0;
		const input = element<VscodeTextarea>('vscode-textarea[aria-label="Message omp"]');
		function draftText(): string { return input.value; }
		function savedDraftText(sessionId = context.sessionId): string | undefined {
			const saved = Reflect.get(window, "testState") as { composerDrafts?: Record<string, { text: string }> } | undefined;
			return saved?.composerDrafts?.[sessionId]?.text;
		}
		function fileReviewStarter(): VscodeButton {
			const starter = [...document.querySelectorAll<VscodeButton>(".starter")].find(choice => choice.querySelector(".starter-title")?.textContent === "Find bugs in the open file");
			check(starter, "The empty conversation did not offer its file-review starter");
			return starter;
		}
		const mixedQuotePath = `release's "draft" notes.md`;
		function checkAttachByPathNotice(): void {
			check([...document.querySelectorAll<HTMLElement>(".notice.warning")].some(notice => visible(notice) && /attach .*by path/i.test(notice.textContent ?? "")), "Refusing an inline path did not explain how to attach it by path");
		}

		switch (scenario) {
			case "session-commands": {
				const actions: Array<[string, PanelCommand]> = [
					["Session Start vs. Current", "reviewChanges"], ["Restore Last Checkpoint…", "undoTurn"],
					["Rewind to a message…", "rewind"], ["Fork conversation", "fork"],
					["New conversation (same session)", "newInPlace"], ["Switch to earlier transcript…", "resumeTranscript"],
					["Compact context", "compact"], ["Goal…", "goal"], ["Subagents…", "agents"],
					["Voice mode", "voiceStart"], ["Continue in omp's terminal UI", "openTui"],
					["Copy last response", "copyLast"], ["Rename…", "rename"], ["Log in to provider…", "login"],
					["Log out…", "logout"], ["omp settings", "settings"], ["New background session here", "newSession"],
					["Stop session", "stopSession"],
				];
				for (const [label, name] of actions) await command(label, name);
				send({ type: "meta", meta: { ...meta, status: "stopped" } });
				await openActions();
				check(!menuItem("Stop session"), "Stopped chat still offers to stop the session");
				choose("Resume session");
				menuClosed();
				expectPosts({ type: "command", name: "resumeSession" });
				const resume = element<VscodeButton>(".banner vscode-button");
				check(resume.textContent === "Resume" && input.disabled, "Stopped chat did not offer Resume alongside a read-only composer");
				click(resume);
				expectPosts({ type: "command", name: "resumeSession" });
				break;
			}
			case "header-shortcuts": {
				for (const [label, name] of [["Usage Dashboard", "openDashboard"], ["Open Sessions Board", "openBoard"]] as const) {
					click(element(`.header [aria-label="${label}"]`));
					expectPosts({ type: "command", name });
				}
				await openActions();
				check(!menuItem("Redo Checkpoint") && !document.querySelector(".header .chip-btn"), "History shortcuts appeared with zero changed files or redo entries");
				check(press(element(".session-menu [role=menu]"), "Escape").defaultPrevented, "Escape did not consume the open menu");
				menuClosed(); expectPosts();
				const summary = element('summary[aria-label="Session actions"]');
				summary.focus();
				send({ type: "meta", meta: { ...meta, changedFiles: 1 } });
				send({ type: "checkpoints", redo: 2 });
				await updated();
				check(active() === summary && !element<HTMLDetailsElement>(".session-menu").open, "History updates disconnected or opened the focused Session summary");
				const [history, redo] = document.querySelectorAll<VscodeButton>(".header .chip-btn");
				check(history?.textContent === "Captured history · 1 file" && redo?.textContent === "Redo Checkpoint", "Header did not offer shortcuts for the reported history and redo entries");
				history.focus();
				send({ type: "meta", meta: { ...meta, changedFiles: 2 } });
				await updated();
				check(active() === history && element(".header .chip-btn").textContent === "Captured history · 2 files", "Updated captured-history count lost keyboard focus or used a stale label");
				press(history, "Enter"); expectPosts({ type: "command", name: "reviewChanges" });
				click(redo); expectPosts({ type: "command", name: "redoTurn" });
				send({ type: "checkpoints", redo: 1 });
				await command("Redo Checkpoint", "redoTurn");
				input.focus();
				send({ type: "checkpoints", redo: 0 });
				await updated();
				check(active() === input && !visible(redo), "Clearing redo left its shortcut visible or took focus from the composer");
				await openActions();
				check(!menuItem("Redo Checkpoint"), "Redo remained in Session actions after the host cleared it");
				break;
			}
			case "review-request": {
				const summary = element('summary[aria-label="Session actions"]');
				summary.focus();
				send({ type: "meta", meta: { ...meta, status: "waiting" } });
				send({ type: "dialogs", requests: ["withdrawn", "remaining"].map(id => ({ type: "extension_ui_request", id, method: "select", title: id, options: ["Yes", "No"] })) });
				await updated();
				const questions = element(".question-toggle");
				const review = element<VscodeButton>(".banner .review-request");
				check(active() === summary && visible(review) && questions.textContent?.includes("Questions (2)"), "Assigned questions stole focus or did not expose both requests");
				review.focus();
				event({ type: "extension_ui_request", id: "withdraw", method: "cancel", targetId: "withdrawn" });
				await updated();
				check(active() === review && visible(review) && questions.textContent?.includes("Questions (1)"), "Cancelling one question removed Review request or dropped its focus while another remained");
				press(review, "Enter");
				check(active() === questions && questions.getAttribute("aria-expanded") === "false", "Review request did not focus the closed Questions toggle");
				expectPosts();
				break;
			}
			case "execution-settings": {
				setField(input, "Unsent draft");
				await command("Fast mode: off", "toggleFast");
				await command("Auto-compaction: on", "toggleAutoCompact");
				send({ type: "contextActions", state: { ...contextActions, autoCompactionPending: true } });
				await openActions();
				const fast = menuItem("Fast mode: off");
				const compaction = menuItem("Auto-compaction: on");
				check(fast && compaction, "Menu claimed unacknowledged settings were applied");
				check(compaction.getAttribute("aria-disabled") === "true", "Auto-compaction allowed another activation before acknowledgement");
				fast.focus();
				send({ type: "state", state: { ...state, fastModeEnabled: true, autoCompactionEnabled: false } });
				await updated();
				check(active() === fast && menuItem("Fast mode: on") === fast && menuItem("Auto-compaction: on") === compaction, "Fast acknowledgement did not refresh the retained action independently or preserve its focus");
				compaction.focus();
				send({ type: "contextActions", state: { ...contextActions, autoCompactionEnabled: false } });
				await updated();
				check(active() === compaction && menuItem("Auto-compaction: off") === compaction && compaction.getAttribute("aria-disabled") !== "true", "Auto-compaction acknowledgement left a stale or disabled action, or moved focus");
				expectPosts();
				press(compaction, "Enter");
				menuClosed(); expectPosts({ type: "command", name: "toggleAutoCompact", contextGeneration: context.generation });
				await command("Fast mode: on", "toggleFast");
				await openActions();
				mouseDown(element(".transcript"));
				menuClosed(); expectPosts();
				check(draftText() === "Unsent draft", "Execution settings or menu dismissal changed the draft");
				break;
			}
			case "menu-switching": {
				event({ type: "agent_start" });
				await updated();
				setField(input, "Keep this draft selected.");
				input.wrappedElement.setSelectionRange(5, 15, "backward");
				await openActions();
				const disclosure = element<HTMLDetailsElement>(".session-menu");
				const wrap = element<VscodeButton>('.session-menu [aria-pressed="false"]');
				check(wrap.textContent === "Wrap lines: off", "Fresh menu did not report its current wrapping setting");
				click(wrap);
				const { promise: closed, resolve } = Promise.withResolvers<void>();
				disclosure.addEventListener("toggle", () => resolve(), { once: true });
				click(element(":scope > summary", disclosure));
				await closed;
				menuClosed(); expectPosts();
				await openActions();
				const retainedWrap = element<VscodeButton>('.session-menu [aria-pressed="true"]');
				check(visible(retainedWrap) && retainedWrap.textContent === "Wrap lines: on", "Reopening Session actions lost the panel's wrapping selection");
				click(element(".mode-btn"));
				await updated();
				check(!disclosure.open && visible(element(".mode-menu")) && document.querySelectorAll('[role="menu"]').length === 1, "Opening permissions left Session actions open alongside it");
				expectPosts();
				click(element(".model-setting [aria-haspopup=menu]"));
				await updated();
				const filter = element<VscodeTextfield>('.picker [aria-label="Filter models"]');
				check(visible(filter) && document.activeElement === filter && !document.querySelector(".mode-menu"), "Opening model selection did not replace the permission menu and focus its filter");
				expectPosts({ type: "getModels" });
				check(press(filter.wrappedElement, "Escape").defaultPrevented, "Escape in the busy model filter did not consume the menu dismissal");
				menuClosed(); expectPosts();
				check(active() === input && input.shadowRoot?.activeElement === input.wrappedElement, "Escape from the model filter did not return keyboard focus to the composer");
				check(draftText() === "Keep this draft selected." && input.wrappedElement.selectionStart === 5 && input.wrappedElement.selectionEnd === 15 && input.wrappedElement.selectionDirection === "backward", "Switching or dismissing menus changed the draft selection");
				await openActions();
				const action = menuItem("Find in conversation");
				check(action, "Session actions did not offer Find in conversation");
				action.focus();
				check(press(action, "f", { ctrlKey: true }).defaultPrevented, "Ctrl+F did not open conversation Find from Session actions");
				await updated();
				const find = element<VscodeTextfield>('.find-bar [aria-label="Find in conversation"]');
				check(active() === find && visible(find) && disclosure.open, "Ctrl+F did not focus Find while preserving the open menu");
				check(press(find.wrappedElement, "Escape").defaultPrevented && !visible(find) && disclosure.open, "Escape from Find dismissed the Session menu instead of Find");
				expectPosts();
				send({ type: "focusComposer" });
				check(active() === input && element<HTMLDetailsElement>(".session-menu").open, "Focus Chat did not focus the busy composer with Session actions still open");
				check(press(input.wrappedElement, "Escape").defaultPrevented, "Escape did not consume Session actions after Focus Chat");
				menuClosed(); expectPosts();
				press(input.wrappedElement, "Escape");
				expectPosts();
				break;
			}
			case "assistant-submenus": {
				const animationFrame = Reflect.get(window, "testAnimationFrame") as typeof requestAnimationFrame;
				for (const [label, type] of [["Advisor…", "advisor"], ["Skillful…", "skillful"]] as const) {
					for (const [choice, action] of [["On", "on"], ["Off", "off"], ["Status", "status"]] as const) {
						await openActions();
						choose(label);
						// A second user gesture comes after Chromium can dispatch the native disclosure toggle.
						const { promise: painted, resolve } = Promise.withResolvers<void>();
						animationFrame(() => animationFrame(() => resolve()));
						await painted;
						await updated();
						const menu = element('[role="menu"]');
						check(visible(menu) && document.querySelectorAll('[role="menu"]').length === 1 && !menuItem("Stop session"), `${label} did not replace the Session actions menu`);
						expectPosts();
						choose(choice);
						menuClosed(); expectPosts({ type, action });
					}
				}
				send({ type: "connection", connected: false });
				await openActions();
				check(!menuItem("Advisor…") && !menuItem("Skillful…"), "Disconnected chat offered live Advisor or Skillful controls");
				const find = menuItem("Find in conversation");
				check(find, "Disconnected chat lost its reading actions");
				find.focus();
				send({ type: "connection", connected: true });
				await updated();
				check(active() === find && menuItem("Skillful…"), "Connecting did not update the open menu in place");
				choose("Advisor…");
				await updated();
				choose("Status");
				menuClosed(); expectPosts({ type: "advisor", action: "status" });
				await openActions();
				choose("Skillful…");
				const status = menuItem("Status");
				check(status, "Missing Skillful status action");
				await status.updateComplete;
				status.focus();
				send({ type: "connection", connected: false });
				menuClosed(); expectPosts();
				check(active() === element(".session-menu > summary"), "A disconnected submenu lost keyboard focus");
				break;
			}
			case "prewalk": {
				const draft = "Keep the planning draft.\n\nDo not send it.";
				setField(input, draft);
				async function expectUnavailable(reason: string): Promise<void> {
					await openActions();
					check(!menuItem("Prewalk…"), `Prewalk appeared ${reason}`);
					mouseDown(element(".transcript"));
					menuClosed(); expectPosts();
				}
				await expectUnavailable("without a registered command");
				// The panel relays available_commands_update to the webview as a commands message.
				send({ type: "commands", commands: [{ name: "prewalk", source: "extension" }] });
				await expectUnavailable("with only an extension command of the same name");
				send({ type: "commands", commands: [{ name: "prewalk", source: "builtin" }] });
				const animationFrame = Reflect.get(window, "testAnimationFrame") as typeof requestAnimationFrame;
				const acknowledgements: string[] = [];
				for (const [label, action, response] of [
					["Arm Prewalk", "arm", "Prewalk on: model handoff armed."],
					["Disarm Prewalk", "disarm", "Prewalk off: canceled this session's pending handoff; keeping the active model."],
				] as const) {
					await openActions();
					const item = menuItem("Prewalk…");
					check(item && item.previousElementSibling === menuItem("Fast mode: off") && item.querySelector(".kbd")?.textContent === "/prewalk", "Prewalk was not shown immediately after Fast mode with its command hint");
					click(item);
					// Let Chromium settle the native disclosure toggle before the second gesture.
					const { promise: painted, resolve } = Promise.withResolvers<void>();
					animationFrame(() => animationFrame(() => resolve()));
					await painted;
					await updated();
					const submenu = element('[role="menu"]');
					check(visible(submenu) && document.querySelectorAll('[role="menu"]').length === 1 && !menuItem("Fast mode: off"), "Prewalk did not replace the Session actions menu");
					check(menuItem("Arm Prewalk", submenu)?.querySelector(".kbd")?.textContent === "/prewalk" && menuItem("Disarm Prewalk", submenu)?.querySelector(".kbd")?.textContent === "/prewalk off", "Prewalk did not offer both explicit actions with their command hints");
					expectPosts();
					choose(label);
					menuClosed(); expectPosts({ type: "prewalk", action });
					check(draftText() === draft, `${label} altered the unsent draft`);
					event({ type: "command_output", text: response, messageId: `prewalk-${action}` });
					await updated();
					acknowledgements.push(response);
					const outputs = [...document.querySelectorAll<HTMLElement>(".command-output")].filter(visible).map(output => output.textContent);
					check(JSON.stringify(outputs) === JSON.stringify(acknowledgements), `Chat did not display the native acknowledgement for ${label}`);
					check(draftText() === draft, `Native ${label} output altered the unsent draft`);
				}
				send({ type: "connection", connected: false });
				await expectUnavailable("while disconnected despite having the built-in command");
				send({ type: "connection", connected: true });
				send({ type: "meta", meta: { ...meta, status: "stopped" } });
				await expectUnavailable("in a stopped session");
				send({ type: "meta", meta });
				await expectUnavailable("before the resumed host reconnects");
				send({ type: "commands", commands: [] });
				send({ type: "connection", connected: true });
				await openActions();
				send({ type: "commands", commands: [{ name: "prewalk", source: "builtin" }] });
				await updated();
				choose("Prewalk…");
				check(menuItem("Arm Prewalk"), "Expected an open Prewalk submenu before the catalog changed");
				send({ type: "commands", commands: [] });
				menuClosed(); expectPosts();
				await expectUnavailable("after the native catalog removed it");
				break;
			}
			case "tool-cards": {
				send({ type: "chatConfig", toolCardsCollapsed: true, sendWhileBusy: "steer", settingDefaults: {} });
				for (const id of ["first-card", "second-card"]) {
					event({ type: "tool_execution_start", toolCallId: id, toolName: "example_tool", args: { request: id } });
					event({ type: "tool_execution_end", toolCallId: id, toolName: "example_tool", result: { content: [{ type: "text", text: `Output for ${id}` }] } });
				}
				await updated();
				const cards = ["first-card", "second-card"].map(id => element<HTMLDetailsElement>(`details[data-tool-call-id="${id}"]`));
				const bodies = cards.map(card => element(":scope > .tbody", card));
				check(bodies.every(body => !visible(body)), "Configured collapsed cards unexpectedly exposed their bodies");
				click(element(":scope > summary", cards[0]));
				check(visible(bodies[0]) && !visible(bodies[1]), "Could not open just the first card");
				await openActions(); choose("Collapse / expand all tool cards"); menuClosed();
				check(bodies.every(body => !visible(body)), "Toggle all did not collapse a mixed set of cards");
				await openActions(); choose("Collapse / expand all tool cards"); menuClosed();
				await updated();
				check(bodies.every(body => visible(body) && body.textContent?.includes("Output for")), "Toggle all did not reveal each tool's output");
				check(press(input.wrappedElement, "t", { code: "KeyT", altKey: true }).defaultPrevented && bodies.every(body => !visible(body)), "Alt+T did not collapse the tool cards just opened by the menu");
				expectPosts();
				break;
			}
			case "model-picker": {
				const other = { provider: "secondary", id: "shared", name: "Alternative", reasoning: true, input: ["text", "image"] };
				const models = [original, other];
				const openPicker = async () => {
					click(element(".model-setting [aria-haspopup=menu]"));
					await updated();
					expectPosts({ type: "getModels" });
				};
				await openPicker();
				const picker = element(".picker[role=menu]");
				const filter = element<VscodeTextfield>('vscode-textfield[aria-label="Filter models"]', picker);
				check(visible(picker) && picker.textContent?.includes("Loading models") && document.activeElement === filter, "Opening the model picker did not show loading or focus its filter");
				const loaded = { type: "models" as const, models, levels: [] };
				send({ ...loaded, starred: [] });
				await updated();
				const choices = () => [...picker.querySelectorAll<VscodeButton>('[role="menuitemradio"]')];
				const star = (name: string) => element<VscodeButton>(`[aria-label="${name}"]`, picker);
				setField(filter, "SECONDARY/shared");
				await updated();
				check(choices().length === 1 && choices()[0].textContent?.includes("Alternative") && choices()[0].getAttribute("aria-checked") === "false", "Provider/id filtering matched the same ID from the wrong provider or treated it as selected");
				setField(filter, "unmatched-model");
				check(!choices().length && visible(picker), "An unmatched query exposed unrelated models or closed the picker");
				setField(filter, "Alternative");
				await updated();
				const starring = star("Star Alternative");
				starring.focus();
				press(starring, "Enter");
				expectPosts({ type: "starModel", provider: other.provider, id: other.id });
				check(visible(picker) && filter.value === "Alternative" && starring.getAttribute("aria-pressed") === "false", "Starring closed the menu, altered its filter, or claimed unacknowledged success");
				send({ type: "state", state: { ...state, fastModeEnabled: true } });
				await updated();
				check(active() === star("Star Alternative"), "State refresh lost keyboard focus on Star before acknowledgement");
				send({ ...loaded, starred: ["secondary/shared"] });
				await updated();
				const unstar = star("Unstar Alternative");
				check(active() === unstar && unstar.getAttribute("aria-pressed") === "true" && choices().length === 1, "Favorite acknowledgement did not retain logical focus or the active filter");
				send({ type: "state", state });
				await updated();
				check(active() === star("Unstar Alternative"), "Later state refresh lost keyboard focus on Unstar");
				setField(filter, "");
				await updated();
				const [favorite, current] = choices();
				check(favorite?.textContent?.includes("Alternative") && current?.getAttribute("aria-checked") === "true", "A favorite was not listed first independently of the current model");
				check(press(filter.wrappedElement, "ArrowDown").defaultPrevented && document.activeElement === favorite, "ArrowDown did not move focus from the model filter to the first choice");
				click(favorite);
				menuClosed(); expectPosts({ type: "setModel", provider: other.provider, id: other.id });
				check(element(".model-setting .setting-value").textContent === "Original", "Model chip changed before host acknowledgement");
				send({ type: "modelsUnavailable", reason: "invalidated" });
				send({ type: "state", state: { ...state, model: other } });
				check(element(".model-setting .setting-value").textContent === "Alternative", "Acknowledged model did not reach the footer");
				await openPicker();
				const reopened = element(".picker");
				check(reopened.textContent?.includes("Loading models…") && !reopened.querySelector('[role="menuitemradio"]'), "Changing the model left stale cached options selectable while refreshing");
				send({ ...loaded, model: other, starred: ["secondary/shared"] });
				await updated();
				check(element('[aria-checked="true"]', reopened).textContent?.includes("Alternative"), "Reopened picker did not show the acknowledged selection");
				const unstarring = element<VscodeButton>('[aria-label="Unstar Alternative"]', reopened);
				unstarring.focus();
				click(unstarring);
				expectPosts({ type: "starModel", provider: other.provider, id: other.id });
				send({ ...loaded, starred: [] });
				// Give the menu its refill turn, then move focus before its new Elements commit.
				await Promise.resolve();
				input.focus();
				await updated();
				check(active() === input && element('[aria-label="Star Alternative"]', reopened).getAttribute("aria-pressed") === "false" && element('[role="menuitemradio"]', reopened).textContent?.includes("Original"), "Unstar acknowledgement stole outside focus or did not restore unpinned order");
				break;
			}
			case "keyboard-menu-focus": {
				await openActions(true);
				const first = menuItem("Session Start vs. Current");
				check(first && active() === first, "Keyboard opening did not focus the first Session action after Elements committed");
				check(press(first, "ArrowDown").defaultPrevented && active() === menuItem("Restore Last Checkpoint…"), "ArrowDown did not navigate Session actions immediately after opening");
				press(element(".session-menu [role=menu]"), "Escape");
				menuClosed(); expectPosts();
				const loaded = { type: "models" as const, models: [original], levels: ["low", "medium", "high"], starred: [] };
				send({ type: "state", state: { ...state, thinkingLevel: "medium" } });
				send(loaded);
				await updated();
				const trigger = element<VscodeButton>(".thinking-btn");
				trigger.focus();
				press(trigger, "Enter");
				await updated();
				expectPosts({ type: "getModels" });
				const selected = element('.thinking-menu [aria-checked="true"]');
				check(selected.textContent === "medium" && active() === selected, "Keyboard opening did not focus the selected Thinking level after Elements committed");
				const high = element('.thinking-menu [data-level="high"]');
				check(press(selected, "ArrowDown").defaultPrevented && active() === high, "ArrowDown did not navigate Thinking choices immediately after opening");
				press(high, "Escape");
				menuClosed(); expectPosts();
				trigger.focus();
				send({ type: "state", state: { ...state, thinkingLevel: "high" } });
				await updated();
				const refreshed = element<VscodeButton>(".thinking-btn");
				check(active() === refreshed && refreshed.getAttribute("aria-label") === "Thinking level: high", "State refresh did not retain focus on the updated footer setting");
				press(refreshed, "Enter");
				await updated();
				expectPosts({ type: "getModels" });
				input.focus();
				send({ ...loaded, levels: ["low", "high"] });
				await updated();
				const refreshedMenu = element(".thinking-menu");
				check(active() === input && visible(refreshedMenu) && !refreshedMenu.querySelector('[data-level="medium"]'), "The delayed Thinking catalogue update stole outside focus or kept stale choices");
				break;
			}
			case "model-list-results": {
				async function openModelMenu(): Promise<HTMLElement> {
					click(element(".model-setting [aria-haspopup=menu]"));
					await updated();
					expectPosts({ type: "getModels" });
					return element(".picker");
				}
				const empty = { type: "models" as const, models: [], levels: [], starred: [] };
				const menu = await openModelMenu();
				check(menu.textContent?.includes("Loading models…"), "An uncached Model picker did not report pending loading");
				send(empty);
				await updated();
				check(menu.textContent?.includes("No models available.") && !menu.textContent.includes("Loading models"), "A successful empty response left Model loading or showed the wrong status");
				mouseDown(element(".transcript")); menuClosed();
				const retry = await openModelMenu();
				check(retry.textContent?.includes("Loading models…"), "Retry after an empty result did not show the outstanding load");
				send({ type: "modelsUnavailable", reason: "failed" });
				await updated();
				check(retry.textContent?.includes("Could not load models.") && !retry.textContent.includes("Loading models"), "A failed response left Model loading or looked like an empty success");
				mouseDown(element(".transcript")); menuClosed();
				const recovered = await openModelMenu();
				check(recovered.textContent?.includes("Loading models…"), "Retry after a failed result did not show the outstanding load");
				const available = { provider: "recovered", id: "available", name: "Available model" };
				send({ ...empty, models: [available] });
				await updated();
				check(!recovered.textContent?.includes("Could not load models") && !recovered.textContent?.includes("No models available"), "Recovery kept a stale model status beside the available options");
				click(element('[role="menuitemradio"][aria-label^="Available model"]', recovered));
				menuClosed(); expectPosts({ type: "setModel", provider: available.provider, id: available.id });
				break;
			}
			case "picker-layout": {
				check(innerWidth === 360 && innerHeight === 280, "The picker fixture did not open in a short sidebar");
				send({ type: "chatConfig", toolCardsCollapsed: true, sendWhileBusy: "steer", settingDefaults: { thinkingLevel: "medium" } });
				await openActions();
				choose("Help");
				const help = element<HTMLDetailsElement>(".composer-shortcuts");
				check(help.open && visible(help), "Help was not expanded in the short sidebar");
				const choices = Array.from({ length: 20 }, (_, i) => ({ provider: "example", id: `model-${i}`, name: `Model ${i + 1}` }));
				const loaded = { type: "models" as const, models: choices, levels: ["low", "medium", "high"], starred: [] };
				async function resizeSidebar(step: string, width: number): Promise<void> {
					await browserStep(step);
					const animationFrame = Reflect.get(window, "testAnimationFrame") as typeof requestAnimationFrame;
					const { promise: painted, resolve } = Promise.withResolvers<void>();
					animationFrame(() => animationFrame(() => resolve()));
					await painted;
					await updated();
					check(innerWidth === width && innerHeight === 280 && help.open, "The short sidebar did not narrow with Help still open");
				}
				function hit(control: HTMLElement): void {
					const bounds = control.getBoundingClientRect();
					const target = document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
					check(target && control.contains(target), `Control was not pointer-reachable: ${control.getAttribute("aria-label")}`);
				}
				for (const edge of ["first", "last"] as const) {
					const trigger = element(".model-setting [aria-haspopup=menu]");
					trigger.focus();
					click(trigger);
					expectPosts({ type: "getModels" });
					send(loaded);
					await updated();
					const picker = element(".picker");
					const filter = element<VscodeTextfield>('[aria-label="Filter models"]', picker);
					const list = element(".plist", picker);
					if (edge === "first") {
						fullyVisible(picker);
						setField(filter, "Model ");
						await resizeSidebar("narrow-model-sidebar", 290);
						check(filter.value === "Model ", "Resizing the open Model picker changed the filter text");
					}
					const options = [...list.querySelectorAll<VscodeButton>('[role="menuitemradio"]')];
					fullyVisible(picker);
					fullyVisible(filter, picker); hit(filter);
					check(active() === filter && press(filter.wrappedElement, "ArrowDown").defaultPrevented && active() === options[0], "Model filter or first choice was not keyboard reachable with Help open");
					if (edge === "last") {
						const lastStar = element('[aria-label="Star Model 20"]', list);
						check(press(options[0], "End").defaultPrevented && active() === lastStar, "End did not reach the final model's favorite control");
						press(lastStar, "ArrowUp");
					}
					const index = edge === "first" ? 0 : options.length - 1;
					const option = options[index];
					check(active() === option, `Keyboard navigation did not reach the ${edge} model`);
					const row = option.parentElement;
					check(row, "Model option had no visible row");
					fullyVisible(row, list); hit(option); hit(element('[aria-pressed]', row));
					fullyVisible(filter, picker); hit(filter);
					if (edge === "first") click(option);
					else press(option, "Enter");
					menuClosed(); expectPosts({ type: "setModel", provider: choices[index].provider, id: choices[index].id });
				}
				const thinking = element(".thinking-btn");
				thinking.focus();
				press(thinking, "Enter");
				expectPosts({ type: "getModels" });
				await updated();
				send(loaded);
				await updated();
				const menu = element(".thinking-menu");
				await resizeSidebar("narrow-thinking-sidebar", 230);
				fullyVisible(menu);
				const high = element('[data-level="high"]', menu);
				const current = element('[aria-checked="true"]', menu);
				check(active() === current && press(current, "End").defaultPrevented && active() === high, "The narrowed Thinking menu lost focus or its last option");
				fullyVisible(high, menu); hit(high);
				const configuredDefault = element<VscodeButton>('[data-level="default"]', menu);
				check(configuredDefault.textContent === "default (medium)" && !configuredDefault.disabled, "The narrowed Thinking menu did not offer the configured default");
				check(press(high, "Home").defaultPrevented && active() === configuredDefault, "The configured default was not keyboard reachable after narrowing");
				fullyVisible(configuredDefault, menu); hit(configuredDefault);
				click(configuredDefault);
				menuClosed(); expectPosts({ type: "setThinking", level: "medium" });
				break;
			}
			case "popup-layout": {
				check(innerWidth === 320 && innerHeight === 500, "The popup fixture did not open in its short split");
				send({ type: "chatConfig", toolCardsCollapsed: true, sendWhileBusy: "steer", settingDefaults: {} });
				const draft = Array.from({ length: 14 }, (_, index) => `Retain popup draft line ${index + 1}.`).join("\n") + "\n@";
				setField(input, draft);
				await updated();
				const completion = element("#composer-completion");
				const items = [...completion.querySelectorAll<HTMLElement>(".pitem")];
				check(visible(completion) && items.length > 1 && input.getAttribute("aria-expanded") === "true", "The long draft did not open file completion in the short split");
				const bounds = completion.getBoundingClientRect();
				check(bounds.left >= 0 && bounds.right <= innerWidth && bounds.top >= 0 && bounds.bottom <= innerHeight, "The completion popup escaped the real viewport bounds");
				const first = items[0]!;
				const last = items.at(-1)!;
				for (const item of [first, last]) {
					// The list scrolls locally. Use its active descendant to reveal each end.
					if (item === last) press(input.wrappedElement, "ArrowUp");
					check(item.getAttribute("aria-selected") === "true" && input.wrappedElement.ariaActiveDescendantElement === item, `Completion did not expose ${item.textContent} as the active option to the native field`);
					const rect = item.getBoundingClientRect();
					const target = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
					check(visible(item) && target && item.contains(target), `Completion option was not pointer-reachable: ${item.textContent}`);
				}
				press(input.wrappedElement, "ArrowDown");
				check(document.activeElement === input && input.shadowRoot?.activeElement === input.wrappedElement && element('[aria-selected="true"]', completion) === first, "Keyboard completion did not retain composer focus and active selection");
				press(input.wrappedElement, "Escape");
				check(!visible(completion) && draftText() === draft, "Escape submitted or changed the unfinished completion draft");
				setField(input, draft);
				press(input.wrappedElement, "ArrowUp");
				press(input.wrappedElement, "Enter");
				press(input.wrappedElement, "Enter", { repeat: true });
				check(draftText() === `${draft}terminal ` && !visible(completion) && !posts.some(post => post.type === "prompt" || post.type === "abort"), "Holding Enter on the last completion sent or corrupted the draft");
				setField(input, draft);
				const field = input.wrappedElement;
				press(field, "Escape");
				field.setSelectionRange(5, 15, "backward");
				const toggle = element<VscodeButton>(".send-options");
				click(toggle);
				const chooser = element(".busy-send-chooser");
				const idle = element<HTMLFieldSetElement>(".draft-send-options", chooser);
				const immediate = element<HTMLInputElement>('#send-now[type="radio"]', idle);
				const queue = element<HTMLInputElement>('#queue-new-task[type="radio"]', idle);
				check(visible(chooser) && chooser.querySelectorAll("fieldset").length === 1 && chooser.querySelectorAll('input[type="radio"]').length === 2
					&& element("legend", idle).textContent === "This draft" && !visible(chooser.querySelector(".delivery-settings")), "Idle Send did not offer just the This draft group");
				check(immediate.checked && !queue.checked && active() === immediate && !immediate.disabled && !queue.disabled
					&& immediate.labels?.[0]?.textContent?.trim() === "Send immediately" && queue.labels?.[0]?.textContent?.trim() === "Queue new task",
					"Idle Send did not focus Send immediately and offer Queue new task");
				queue.focus();
				click(queue);
				check(queue.checked && active() === queue && element(".send-draft", chooser).textContent === "Queue task", "Selecting Queue new task did not leave the idle action ready for confirmation");
				expectPosts();
				event({ type: "agent_start" });
				await updated();
				check(!visible(chooser) && toggle.getAttribute("aria-expanded") === "false" && active() === input && input.shadowRoot?.activeElement === field,
					"Starting work did not dismiss idle Send options and restore native composer focus");
				check(draftText() === draft && field.selectionStart === 5 && field.selectionEnd === 15 && field.selectionDirection === "backward",
					"Starting work changed the draft or its selection");
				click(toggle);
				const [thisDraft, working, extra] = chooser.querySelectorAll<HTMLFieldSetElement>("fieldset");
				const actions = [
					["steer", "Steer current turn"],
					["followUp", "Queue follow-up"],
					["interrupt", "Interrupt and send"],
				] as const;
				check(visible(chooser) && thisDraft && working && !extra && element("legend", thisDraft).textContent?.trim() === "This draft"
					&& element("legend", working).firstChild?.textContent === "Send while working" && element("legend span", working).textContent === "Session default"
					&& visible(chooser.querySelector(".delivery-settings")), "Working Send did not offer This draft before the session defaults and settings");
				const checkedRadios = () => chooser.querySelectorAll('input[type="radio"]:checked');
				check(checkedRadios().length === 1 && active() === element("#busy-send-steer:checked", working), "Working Send did not focus the selected Steer current turn action after dismissing the idle queue choice");
				const sendButton = element<VscodeButton>(".send-draft", chooser);
				const once = element<HTMLInputElement>('#queue-new-task[type="radio"]', thisDraft);
				check(thisDraft.querySelectorAll('input[type="radio"]').length === 1 && working.querySelectorAll('input[type="radio"]').length === actions.length
					&& !visible(chooser.querySelector("#send-now")) && visible(once) && !once.disabled && !once.checked
					&& once.labels?.[0]?.textContent?.trim() === "Queue new task", "Working Send did not offer just one one-shot choice and three session choices");
				once.focus();
				fullyVisible(once, chooser);
				click(once);
				check(once.checked && checkedRadios().length === 1 && active() === once && sendButton.textContent?.trim() === "Queue task", "Working Send could not select just this draft");
				expectPosts();
				for (const [action, label] of actions) {
					const radio = element<HTMLInputElement>(`#busy-send-${action}[type="radio"]`, working);
					check(!radio.disabled && radio.labels?.[0]?.textContent?.trim() === label, `Working Send did not offer ${label}`);
					radio.focus();
					radio.scrollIntoView({ block: "nearest" });
					const rect = radio.getBoundingClientRect();
					const target = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
					check(visible(radio) && target && radio.contains(target), `Delivery radio was not pointer-reachable: ${action}`);
					radio.click();
					await updated();
					const selected = element<HTMLInputElement>(`#busy-send-${action}`);
					check(checkedRadios().length === 1 && selected.checked && active() === selected
						&& getComputedStyle(element(`label[for="busy-send-${action}"]`)).fontWeight === "600", `Selecting ${action} did not leave it as the sole checked and focused delivery radio`);
					check(draftText() === draft && !posts.some(post => post.type === "prompt" || post.type === "abort"), `Selecting ${action} changed or sent the draft`);
					check(sendButton.textContent === label, `Working Send did not offer to confirm ${label}`);
					fullyVisible(sendButton, chooser);
				}
				press(element<HTMLInputElement>("#busy-send-interrupt"), "Escape");
				check(!visible(chooser) && active() === toggle && draftText() === draft && !posts.some(post => post.type === "prompt"), "Escape from delivery choices did not return focus to Send options without sending or changing the draft");
				await browserStep("popup-shorter");
				send({ type: "dialogs", requests: [{ type: "extension_ui_request", id: "popup-page-scroll", method: "confirm", title: "Concurrent confirmation", message: "Review this choice. ".repeat(90) }] });
				await updated();
				toggle.scrollIntoView({ block: "center" });
				click(toggle);
				check(visible(chooser) && active() === element("#busy-send-interrupt:checked", chooser), "Reopening Send options did not focus the retained working delivery preference");
				document.body.scrollTop = 0;
				window.scrollTo(0, 0);
				const frame = Reflect.get(window, "testAnimationFrame") as typeof requestAnimationFrame;
				await new Promise<void>(resolve => frame(() => frame(() => resolve())));
				flush();
				check(toggle.getBoundingClientRect().top >= innerHeight, "The short split did not scroll the delivery trigger out of view");
				check(!visible(chooser) && draftText() === draft && !posts.some(post => post.type === "prompt" || post.type === "abort"), "An offscreen delivery trigger kept its popup open or dispatched a message");
				break;
			}
			case "permission-and-completion": {
				click(element(".mode-btn"));
				await updated();
				const current = element('.mode-menu [role="menuitemradio"][aria-checked="true"]');
				check(current.querySelector(".mode-label")?.textContent === "Ask" && document.activeElement === current, "Mode menu did not focus the host's current choice");
				click(current);
				menuClosed(); expectPosts();
				await openActions(); choose("Permission mode…"); await updated();
				const plan = [...document.querySelectorAll<VscodeButton>('.mode-menu [role="menuitemradio"]')].find(option => option.querySelector(".mode-label")?.textContent === "Plan");
				check(plan && !element<HTMLDetailsElement>(".session-menu").open, "Session actions did not hand off to the mode picker");
				click(plan); menuClosed(); expectPosts({ type: "setMode", mode: "plan" });
				check(element(".mode-btn .setting-value").textContent === "Ask", "Permission chip changed before policy acknowledgement");
				click(element(".mode-btn"));
				await updated();
				const modeMenu = element(".mode-menu");
				const pendingPlan = [...modeMenu.querySelectorAll<VscodeButton>('[role="menuitemradio"]')].find(option => option.querySelector(".mode-label")?.textContent === "Plan");
				check(pendingPlan && element('[aria-checked="true"] .mode-label', modeMenu).textContent === "Ask", "Reopening before acknowledgement did not retain the reported mode");
				pendingPlan.focus();
				send({ type: "meta", meta: { ...meta, permissionMode: undefined, permissionState: { status: "initializing", revision: 2, requested: "plan" } } });
				await updated();
				check(active() === pendingPlan && !modeMenu.querySelector('[aria-checked="true"], .current') && element(".mode-btn").textContent === "policy pending", "Pending Plan left a stale Ask marker, updated the summary prematurely, or moved focus");
				mouseDown(element(".transcript")); menuClosed();
				click(element(".mode-btn"));
				await updated();
				const pendingMenu = element(".mode-menu");
				const pendingChoice = [...pendingMenu.querySelectorAll<VscodeButton>('[role="menuitemradio"]')].find(option => option.querySelector(".mode-label")?.textContent === "Plan");
				check(pendingChoice && visible(pendingMenu) && !pendingMenu.querySelector('[aria-checked="true"], .current'), "Opening the pending footer setting exposed a mode as current");
				pendingChoice.focus();
				send({ type: "meta", meta: { ...meta, permissionMode: "plan", permissionState: { status: "ready", revision: 2 } } });
				await updated();
				const chosen = element('[aria-checked="true"]', pendingMenu);
				check(active() === pendingChoice && chosen === pendingChoice && pendingMenu.querySelector(".current") === pendingChoice && visible(element('[aria-label="Permission mode: Plan"]')), "Open mode radio and footer did not agree on acknowledged Plan without moving focus");
				press(chosen, "Escape"); menuClosed();
				check(document.activeElement === input, "Escape did not return from the menu to the composer");
				expectPosts();
				setField(input, "/insp src/entry.ts --verbose", "/insp".length);
				const list = element('#composer-completion[role="listbox"]');
				check(visible(list) && input.getAttribute("aria-expanded") === "true", "Typing a slash query did not expose suggestions");
				press(input.wrappedElement, "ArrowDown");
				check(element('[aria-selected="true"] .plabel', list).textContent === "/inspect-short", "ArrowDown did not select the command alias");
				press(input.wrappedElement, "Tab", { shiftKey: true });
				check(!visible(list) && draftText() === "/inspect-short src/entry.ts --verbose" && document.activeElement === input, "Shift+Tab did not stage the selected alias and preserve its arguments");
				expectPosts();
				const field = input.wrappedElement;
				for (const activation of ["Tab", "mousedown", "click", "Enter"]) {
					setField(input, "/inspect");
					const option = element('[aria-selected="true"]', list);
					check(visible(option) && option.querySelector(".plabel")?.textContent === "/inspect", "No /inspect suggestion was offered before moving the caret");
					press(field, "Home");
					// Synthetic keydown does not perform Home's native caret movement.
					field.setSelectionRange(0, 0);
					if (activation === "mousedown") {
						mouseDown(option);
					} else if (activation === "click") {
						option.click();
					} else {
						const event = press(field, activation);
						if (activation === "Enter") check(event.defaultPrevented, "Rejecting a stale completion did not consume Enter");
					}
					check(draftText() === "/inspect" && field.selectionStart === 0 && field.selectionEnd === 0, `Home then ${activation} accepted a stale slash completion`);
					expectPosts();
				}
				const command = "/insp src/entry.ts";
				const caret = "/insp".length;
				setField(input, command, caret);
				check(visible(list), "No slash completion was offered before extending the selection");
				press(field, "End", { shiftKey: true });
				field.setSelectionRange(caret, command.length);
				check(press(field, "Enter").defaultPrevented && draftText() === command && field.selectionStart === caret && field.selectionEnd === command.length, "Extending only the selection end allowed a stale completion to overwrite or send the draft");
				expectPosts();
				setField(input, "/insp"); press(input.wrappedElement, "Escape");
				check(!visible(list) && draftText() === "/insp", "Escape accepted or discarded the unfinished slash draft");
				press(input.wrappedElement, "Tab", { shiftKey: true });
				expectPosts({ type: "setMode", mode: "auto" });
				check(draftText() === "/insp", "Permission shortcut modified the draft");
				send({ type: "meta", meta: { ...meta, permissionMode: "auto" } });
				press(input.wrappedElement, "Tab", { shiftKey: true });
				expectPosts({ type: "setMode", mode: "ask" });
				setField(input, "/p:sum");
				const snippet = element('[role="option"]', list);
				check(visible(snippet) && snippet.textContent?.includes("/p:summary"), "Snippet suggestion did not match the query");
				mouseDown(snippet);
				check(!visible(list) && draftText() === "", "Accepting the snippet left its command in the composer");
				expectPosts({ type: "expandSnippet", name: "summary" });
				send({ type: "insertText", text: "Summarize the changes." });
				check(draftText() === "Summarize the changes.", "Expanded snippet did not replace its command in the draft");
				expectPosts();
				break;
			}
			case "permission-recovery": {
				setField(input, "Read the project overview.");
				const sendButton = element<VscodeButton>(".send");
				check(!sendButton.disabled, "The ready composer did not enable Send for a draft");
				send({ type: "meta", meta: { ...meta, permissionMode: undefined, permissionState: { status: "error", revision: 2, error: "Policy was not acknowledged" } } });
				await updated();
				const errorChip = element('[aria-label="Permission policy not active; choose a mode"]');
				const banner = element(".banner");
				check(visible(banner) && banner.textContent?.includes("Policy was not acknowledged") && sendButton.disabled, "Failed policy did not explain why the draft is blocked");
				click(errorChip);
				await updated();
				const menu = element(".mode-menu");
				check(visible(menu) && !menu.querySelector('[aria-checked="true"]'), "Failed policy appeared active in the recovery menu");
				const plan = [...menu.querySelectorAll<VscodeButton>('[role="menuitemradio"]')].find(option => option.querySelector(".mode-label")?.textContent === "Plan");
				check(plan, "No Plan choice available to recover the policy");
				click(plan); menuClosed(); expectPosts({ type: "setMode", mode: "plan" });
				send({ type: "meta", meta: { ...meta, permissionMode: undefined, permissionState: { status: "initializing", revision: 3, requested: "plan" } } });
				check(element(".mode-btn").textContent === "policy pending" && sendButton.disabled && draftText() === "Read the project overview.", "A pending mode change allowed Send or lost the draft");
				send({ type: "meta", meta: { ...meta, permissionMode: "plan", permissionState: { status: "ready", revision: 3 } } });
				await updated();
				check(visible(element('[aria-label="Permission mode: Plan"]')) && !visible(banner) && !sendButton.disabled, "Acknowledging the selected mode did not unlock the draft");
				check(draftText() === "Read the project overview.", "Recovering permission policy did not retain the draft");
				expectPosts();
				break;
			}
			case "file-completion": {
				async function requestFiles(draft: string, query: string): Promise<number> {
					const { promise: posted, resolve } = Promise.withResolvers<FromWebview>();
					window.addEventListener("test-post", event => resolve((event as CustomEvent<FromWebview>).detail), { once: true });
					setField(input, draft);
					const request = await posted;
					check(request.type === "suggestFiles" && request.query === query, `File completion did not request paths for ${query}`);
					expectPosts(request);
					return request.reqId;
				}
				const fileRequest = requestFiles("Compare @fi", "fi");
				const list = element('#composer-completion[role="listbox"]');
				const initialLabels = [...list.querySelectorAll('[role="option"] .plabel')].map(option => option.textContent);
				check(visible(list) && initialLabels.join("|") === "@File…|@Active File", "Typing a partial mention did not immediately offer @File… before @Active File");
				const reqId = await fileRequest;
				send({ type: "fileSuggestions", reqId: reqId + 1, files: ["stale.ts"] });
				check(!list.textContent?.includes("stale.ts"), "An unrelated file response contaminated the active menu");
				send({ type: "fileSuggestions", reqId, files: ["fixtures/source.ts"] });
				const options = [...list.querySelectorAll<HTMLElement>('[role="option"]')];
				const labels = options.map(option => option.querySelector(".plabel")?.textContent);
				check(labels.join("|") === "@File…|@Active File|@fixtures/source.ts" && options.every(visible), "Matching @path suggestions did not appear after both picker actions");
				mouseDown(options[2]);
				const filePill = element('.mention-chips .mchip[title="fixtures/source.ts"]');
				check(visible(filePill) && filePill.getBoundingClientRect().bottom <= input.getBoundingClientRect().top, "The completed file did not get a pill above the input");
				check(!visible(list) && draftText() === "Compare @fixtures/source.ts " && document.activeElement === input, "Picking a file did not replace just the active mention and return focus to the draft");
				check(visible(element('[aria-label="Remove @fixtures/source.ts"]', filePill)), "The inline path pill lost its accessible token");
				check(element('.draft-context-label', filePill).textContent === "source.ts" && element('.draft-context-location', filePill).textContent === "fixtures", "The inline path pill did not distinguish the filename and its parent");
				const unicodeReqId = await requestFiles("Compare @設", "設");
				send({ type: "fileSuggestions", reqId: unicodeReqId, files: ["設計.md"] });
				const unicodeOption = element('[aria-selected="true"]', list);
				check(visible(unicodeOption) && unicodeOption.querySelector(".plabel")?.textContent === "@設計.md", "Typing @設 did not offer @設計.md");
				check(press(input.wrappedElement, "Enter").defaultPrevented && draftText() === "Compare @設計.md ", "Selecting @設計.md did not stage the exact path");
				check(visible(element('.mention-chips .mchip[title="設計.md"]')), "The Unicode mention did not resolve to the exact inline reference");
				expectPosts();
				const releasePath = "release notes.md";
				for (const [file, expectedDraft] of [[releasePath, 'Compare @"release notes.md" '], [mixedQuotePath, "Compare @release"]] as const) {
					const releaseReqId = await requestFiles("Compare @release", "release");
					send({ type: "fileSuggestions", reqId: releaseReqId, files: [releasePath, mixedQuotePath] });
					const option = [...list.querySelectorAll<HTMLElement>('[role="option"]')].find(item => item.querySelector(".plabel")?.textContent === `@${file}`);
					check(option && visible(option), `The file suggestion did not offer ${file}`);
					mouseDown(option);
					await updated();
					check(draftText() === expectedDraft && savedDraftText() === expectedDraft && !visible(list), `Selecting ${file} did not preserve the expected visible and saved draft`);
					if (file === mixedQuotePath) {
						check(!document.querySelector(".mention-chips .mchip"), "Refusing the mixed-quote suggestion left a bogus file pill");
						checkAttachByPathNotice();
					} else {
						check(visible(element('.mention-chips .mchip[title="release notes.md"]')), "The quoted mention did not resolve to the exact inline reference");
					}
					expectPosts();
				}
				setField(input, "Compare @fi");
				press(input.wrappedElement, "ArrowDown");
				check(press(input.wrappedElement, "Enter").defaultPrevented, "Enter did not accept Active File");
				check(draftText() === "Compare @file " && visible(element('.mchip:has([aria-label="Remove @file"])')), "Active File did not preserve the @file token and pill");
				expectPosts();
				press(input.wrappedElement, "Enter");
				const sent = posts.shift();
				check(sent?.type === "prompt" && sent.text === "Compare @file" && !sent.files?.length, "Explicit Send changed the @file protocol token or treated Active File as an attachment");
				break;
			}
			case "file-picker": {
				const prefix = "Review @file and @fixtures/keep.ts, then ";
				const suffix = "reply to the review.";
				const chips = element(".mention-chips");
				const field = input.wrappedElement;
				const list = element('#composer-completion[role="listbox"]');
				const checkDraft = () => {
					check(draftText() === prefix + suffix && field.selectionStart === prefix.length && field.selectionEnd === prefix.length, "@File… did not remove just the query and restore the caret between the surrounding text");
					check(document.activeElement === input && input.shadowRoot?.activeElement === field, "@File… did not return focus to the composer");
					const activeFile = element('.mchip:has([aria-label="Remove @file"])', chips);
					const path = element('.mchip:has([aria-label="Remove @fixtures/keep.ts"])', chips);
					check(chips.querySelectorAll(".mchip").length === 2 && visible(activeFile) && element('.draft-context-label', activeFile).textContent === "Active File" && visible(path) && element('.draft-context-label', path).textContent === "keep.ts" && element('.draft-context-location', path).textContent === "fixtures", "@File… changed existing context or path pills");
				};
				for (const [query, keyboard] of [["@", true], ["@fi", false]] as const) {
					setField(input, prefix + query + suffix, prefix.length + query.length);
					const option = element('[role="option"]:first-child', list);
					check(visible(option) && option.querySelector(".plabel")?.textContent === "@File…" && option.getAttribute("aria-selected") === "true", "@File… was not the first selected completion");
					if (query === "@") {
						const labels = [...list.querySelectorAll('[role="option"] .plabel')].map(label => label.textContent);
						check(labels.join("|") === "@File…|@Editor Selection|@Active File|@Problems|@Git Changes|@Terminal Output", "The @ menu did not show all context choices in order");
					}
					let pendingRequest: number | undefined;
					if (keyboard) {
						check(press(field, "Enter").defaultPrevented, "@File… did not consume Enter");
					} else {
						const { promise: posted, resolve } = Promise.withResolvers<FromWebview>();
						window.addEventListener("test-post", event => resolve((event as CustomEvent<FromWebview>).detail), { once: true });
						const request = await posted;
						check(request.type === "suggestFiles" && request.query === "fi", "The partial mention did not request inline paths");
						pendingRequest = request.reqId;
						expectPosts(request);
						mouseDown(option);
						option.click();
					}
					expectPosts({ type: "pickFiles" });
					check(!visible(list), "Selecting @File… left the completion list open");
					if (pendingRequest !== undefined) {
						send({ type: "fileSuggestions", reqId: pendingRequest, files: ["fixtures/fi.txt"] });
						check(!visible(list), "A late inline path response reopened completion after selecting @File…");
					}
					checkDraft();
				}
				send({ type: "attachFiles", images: [], files: [{ name: "chosen.txt", path: "/project/examples/chosen.txt" }] });
				await updated();
				checkDraft();
				const attachment = element('.att-file[title="/project/examples/chosen.txt"]');
				check(visible(attachment) && element('.draft-context-label', attachment).textContent === "chosen.txt"
					&& element('.draft-context-location', attachment).textContent === "examples", "The picker result did not show the file name and its parent");
				const paperclip = element<VscodeButton>('vscode-button[aria-label="Add context"]');
				check(paperclip.title === "Add context", "The paperclip tooltip did not identify its context menu");
				click(paperclip);
				const options = [...list.querySelectorAll<HTMLElement>('[role="option"]')];
				check(visible(list) && options.every(visible) && options.map(option => option.querySelector(".plabel")?.textContent).join("|")
					=== "@File…|@Editor Selection|@Active File|@Problems|@Git Changes|@Terminal Output", "Add context did not show all six context choices in order");
				expectPosts();
				checkDraft();
				check(press(field, "Escape").defaultPrevented && !visible(list), "Escape did not dismiss Add context");
				expectPosts();
				checkDraft();
				click(paperclip);
				mouseDown(element('[role="option"]:first-child', list));
				expectPosts({ type: "pickFiles" });
				check(!visible(list), "Selecting @File… from Add context left the completion list open");
				checkDraft();
				const row = element('.draft-context-pills');
				const rowRect = row.getBoundingClientRect();
				const inputRect = input.getBoundingClientRect();
				check(Math.abs(rowRect.left - inputRect.left) < 1 && Math.abs(rowRect.right - inputRect.right) < 1, "The pill row did not use the full composer width");
				const activeFile = element('.mchip:has([aria-label="Remove @file"])', chips);
				const referencedFile = element('.mchip[title="fixtures/keep.ts"]', chips);
				const glyph = paperclip.querySelector('svg')?.innerHTML;
				check(glyph && [attachment, activeFile, referencedFile].every(pill => pill.querySelector('.draft-context-icon svg')?.innerHTML === glyph), "File pills do not all show the paperclip glyph");
				const fileRect = attachment.getBoundingClientRect();
				const activeRect = activeFile.getBoundingClientRect();
				check(activeRect.left > fileRect.right && Math.abs(activeRect.top + activeRect.height / 2 - fileRect.top - fileRect.height / 2) < 1, "An attachment and short context did not fill the same row");
				const box = element('.input-box');
				box.style.width = `${Math.ceil(Math.max(fileRect.width, activeRect.width)) + 24}px`;
				const bounds = row.getBoundingClientRect();
				const narrowFile = attachment.getBoundingClientRect();
				const narrowActive = activeFile.getBoundingClientRect();
				check(narrowActive.top >= narrowFile.bottom, "Pills did not wrap into separate rows in a narrow composer");
				check([narrowFile, narrowActive, referencedFile.getBoundingClientRect()].every(pill => pill.left >= bounds.left && pill.right <= bounds.right), "A wrapped pill extended beyond the available width");
				break;
			}
			case "file-reselection": {
				const attachment = { name: "evidence.txt", path: "/project/inbox/evidence.txt" };
				const keep = { name: "evidence.txt", path: "/project/archive/evidence.txt" };
				const nextAttachment = { name: "evidence.txt", path: "/project/selected/evidence.txt" };
				const reference = "notes/evidence.txt";
				const nextReference = "selected notes/evidence.txt";
				const keepReference = "journal/evidence.txt";
				const literal = `\`@${reference}\``;
				const before = `Compare @${keepReference} with @${reference}, then check @file and leave ${literal} as code.`;
				const after = `Compare @${keepReference} with @"${nextReference}", then check @file and leave ${literal} as code.`;
				setField(input, before);
				send({ type: "attachFiles", images: [], files: [keep, attachment] });
				await updated();
				const activeFile = element('.mchip:has([aria-label="Remove @file"])');
				check(!activeFile.querySelector('.draft-context-reselect'), "Dynamic @file offered to replace an explicit path");
				function checkDraft(text: string, attached: string, mentioned: string): void {
					check(draftText() === text, "Reselection did not preserve the rest of the draft or replaced the wrong token");
					const attachments = [...document.querySelectorAll<HTMLElement>('.attachments .att-file')];
					check(attachments.length === 2 && attachments.every(visible) && attachments[0].title === keep.path && attachments[1].title === attached, "Reselection changed the wrong attachment or appended a duplicate");
					const mentions = [...document.querySelectorAll<HTMLElement>('.mention-chips .mchip')];
					check(mentions.length === 3 && mentions.every(visible) && mentions[0].title === keepReference && mentions[1].title === mentioned && mentions[2].querySelector('[aria-label="Remove @file"]'), "Reselection changed the wrong reference or removed dynamic context");
				}
				function openReplacement(selector: string, identity: string, target: "attachment" | "reference"): number {
					const pill = element(`${selector}[title=${JSON.stringify(identity)}]`);
					const replace = element(`:scope > vscode-button.draft-context-reselect[aria-label=${JSON.stringify(`Replace ${identity}`)}]`, pill);
					check(visible(element(':scope > .draft-context-remove', pill)), "The pill lost its separate remove control");
					click(replace);
					const request = posts[0];
					check(request?.type === "pickFiles" && request.target === target && typeof request.operationId === "number" && request.operationId > 0, `Replacing a ${target} did not request a single-file picker operation`);
					expectPosts({ type: "pickFiles", operationId: request.operationId, target });
					return request.operationId;
				}
				checkDraft(before, attachment.path, reference);
				const cancelAttachment = openReplacement('.attachments .att-file', attachment.path, "attachment");
				send({ type: "attachFiles", operationId: cancelAttachment, images: [], files: [] });
				checkDraft(before, attachment.path, reference);
				const replaceAttachment = openReplacement('.attachments .att-file', attachment.path, "attachment");
				send({ type: "attachFiles", operationId: cancelAttachment, images: [], files: [nextAttachment] });
				checkDraft(before, attachment.path, reference);
				send({ type: "attachFiles", operationId: replaceAttachment, images: [], files: [nextAttachment] });
				checkDraft(before, nextAttachment.path, reference);
				const cancelReference = openReplacement('.mention-chips .mchip', reference, "reference");
				send({ type: "attachFiles", operationId: cancelReference, images: [], files: [] });
				checkDraft(before, nextAttachment.path, reference);
				const replaceReference = openReplacement('.mention-chips .mchip', reference, "reference");
				send({ type: "attachFiles", operationId: replaceReference, images: [], files: [{ name: "evidence.txt", path: `/project/${nextReference}` }] });
				await updated();
				checkDraft(after, nextAttachment.path, nextReference);
				expectPosts();
				const tray = element('.attachments');
				const { promise: added, resolve } = Promise.withResolvers<void>();
				const observer = new MutationObserver(() => {
					if (tray.querySelector('.att-file[title="dropped.txt"]')) resolve();
				});
				const transfer = new DataTransfer();
				transfer.items.add(new File([["Synthetic local drop.", ""].join("\n")], "dropped.txt", { type: "text/plain" }));
				observer.observe(tray, { childList: true });
				try {
					element('.input-box').dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
					await added;
				} finally {
					observer.disconnect();
				}
				await updated();
				const replaceDrop = openReplacement('.attachments .att-file', "dropped.txt", "attachment");
				const nextDrop = { name: "dropped.txt", path: "/project/selected/dropped.txt" };
				send({ type: "attachFiles", operationId: replaceDrop, images: [], files: [nextDrop] });
				check(visible(element('.att-file[title="/project/selected/dropped.txt"]', tray)) && !tray.querySelector('.att-file[title="dropped.txt"]') && draftText() === after, "A dropped file pill did not switch to the chosen path without changing the draft");
				expectPosts();
				click(element(".send"));
				const sent = posts.shift();
				check(sent?.type === "prompt" && sent.text === after && JSON.stringify(sent.files?.map(file => file.path)) === JSON.stringify([keep.path, nextAttachment.path, nextDrop.path]), "Explicit Send did not keep the replacement reference inline and the replacement attachments in the tray payload");
				break;
			}
			case "file-reference-pills": {
				setField(input, "Compare @file and `@literal.ts`.");
				send({ type: "insertText", text: '@"brief @git notes.txt" ' });
				function dropExplorerFiles(...uris: string[]): void {
					const transfer = new DataTransfer();
					transfer.setData("text/uri-list", uris.join("\r\n"));
					element(".input-box").dispatchEvent(new DragEvent("drop", { bubbles: true, dataTransfer: transfer }));
				}
				dropExplorerFiles("file:///project/README", "file:///project/docs/a%20b.md");
				await updated();
				const chips = element(".mention-chips");
				const file = element('[title="brief @git notes.txt"]', chips);
				check(visible(file) && file.getBoundingClientRect().bottom <= input.getBoundingClientRect().top, "The inserted file did not get a pill above the input");
				check(visible(element('[title="README"]', chips)) && visible(element('[title="docs/a b.md"]', chips)), "Dropping workspace URIs did not show both exact file pills");
				check(chips.querySelectorAll(".mchip").length === 4, "The draft showed an extra pill for code or a mention inside a filename");
				check(draftText() === 'Compare @file and `@literal.ts`.\n@"brief @git notes.txt" @"README" @"docs/a b.md" ', "File paths did not remain intact and editable in the draft");
				click(element('[aria-label="Remove @brief @git notes.txt"]', chips));
				check(draftText() === 'Compare @file and `@literal.ts`.\n@"README" @"docs/a b.md" ' && !chips.querySelector('[title="brief @git notes.txt"]') && document.activeElement === input, "Removing the file pill changed unrelated text or left the file in the draft");
				const before = draftText();
				dropExplorerFiles(`file:///project/${encodeURIComponent(mixedQuotePath)}`);
				await updated();
				check(draftText() === before && savedDraftText() === before, "Dropping a path with mixed quotes changed the draft instead of refusing it");
				check(chips.querySelectorAll(".mchip").length === 3 && visible(element('[title="README"]', chips)) && visible(element('[title="docs/a b.md"]', chips)), "Refusing the mixed-quote drop changed the existing file pills");
				checkAttachByPathNotice();
				const mixed = new DataTransfer();
				mixed.setData("text/plain", "Review this:\n/project/a.ts");
				const prose = new DragEvent("drop", { bubbles: true, composed: true, cancelable: true, dataTransfer: mixed });
				const cancelWebviewDrop = (event: DragEvent) => event.preventDefault();
				window.addEventListener("drop", cancelWebviewDrop);
				try { input.wrappedElement.dispatchEvent(prose); }
				finally { window.removeEventListener("drop", cancelWebviewDrop); }
				check(!prose.defaultPrevented && draftText() === before, "Mixed prose and a path did not reach the native textarea unchanged");
				for (const [type, value, name] of [["ResourceURLs", "file:///project/first.ts", "first.ts"], ["CodeFiles", "/project/second.ts", "second.ts"]]) {
					const transfer = new DataTransfer();
					transfer.setData(type, JSON.stringify([value]));
					const drop = new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer });
					element(".transcript").dispatchEvent(drop);
					check(drop.defaultPrevented && draftText().includes(`@${name}`) && visible(element(`[title="${name}"]`, chips)), `Explorer ${type} did not stage its path`);
				}
				send({ type: "insertText", text: '@"docs/meeting notes/" ' });
				await updated();
				const folder = element('[title="docs/meeting notes/"]', chips);
				const folderGlyph = folder.querySelector('.draft-context-icon svg')?.innerHTML;
				const fileGlyph = element('[title="README"]', chips).querySelector('.draft-context-icon svg')?.innerHTML;
				check(visible(folder) && folderGlyph && fileGlyph && folderGlyph !== fileGlyph, "The folder pill did not show a distinct icon from the file pill");
				expectPosts();
				break;
			}
			case "starter-context": {
				click(fileReviewStarter());
				const chips = element(".mention-chips");
				const active = element('.mchip:has([aria-label="Remove @file"])', chips);
				check(document.activeElement === input && draftText().includes("Find bugs in @file") && visible(active) && active.textContent?.includes("Active File"), "The starter did not stage its prompt and Active File context in the composer");
				check(savedDraftText() === draftText() && !document.querySelector("dialog[open]"), "An empty draft did not stage and persist the starter in one action");
				expectPosts();
				setField(input, "Review @file with @selection today.");
				await updated();
				click(element('[aria-label="Remove @file"]', chips));
				check(draftText() === "Review with @selection today." && !chips.textContent?.includes("Active File") && chips.textContent?.includes("Editor Selection") && visible(element('[aria-label="Remove @selection"]', chips)), "Removing one editor context changed unrelated text or removed the other context");
				check(document.activeElement === input, "Removing editor context did not return focus to the draft");
				expectPosts();
				break;
			}
			case "starter-replacement": {
				const field = input.wrappedElement;
				const selection = [5, 14, "backward"] as const;
				function checkKeptDraft(expected: string): void {
					check(draftText() === expected && savedDraftText() === expected, "Closing starter confirmation changed the visible or saved draft");
					check(document.activeElement === input && field.selectionStart === selection[0] && field.selectionEnd === selection[1] && field.selectionDirection === selection[2], "Cancelling starter replacement did not restore the draft selection");
					expectPosts();
				}
				function dialogButton(dialog: HTMLDialogElement, label: string): HTMLElement {
					const button = [...dialog.querySelectorAll<HTMLElement>("button, vscode-button")].find(control => control.textContent?.trim() === label);
					check(button, `Starter confirmation does not offer ${label}`);
					return button;
				}
				async function openReplacement(expected: string): Promise<HTMLDialogElement> {
					field.setSelectionRange(...selection);
					click(fileReviewStarter());
					await updated();
					const dialog = element<HTMLDialogElement>("dialog[open]");
					check(visible(dialog) && dialog.textContent?.includes("Replace draft?") && document.activeElement === dialogButton(dialog, "Cancel"), "Starter did not ask before replacing the draft with focus on Cancel");
					check(draftText() === expected && savedDraftText() === expected, "Opening starter confirmation already replaced the draft");
					expectPosts();
					return dialog;
				}
				check(draftText() === restoredDraft, "The prior draft was not restored before activating the starter");
				const restoredConfirmation = await openReplacement(restoredDraft);
				press(dialogButton(restoredConfirmation, "Cancel"), "Enter");
				check(press(field, "Enter", { repeat: true }).defaultPrevented, "Holding Enter on Cancel sent the kept draft");
				field.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true, composed: true }));
				check(!restoredConfirmation.open, "Cancel left the starter confirmation open");
				checkKeptDraft(restoredDraft);
				const typedDraft = "Keep my newly typed draft.";
				setField(input, typedDraft);
				const typedConfirmation = await openReplacement(typedDraft);
				// Exercise native dialog cancellation, also used by Escape.
				typedConfirmation.requestClose();
				check(!typedConfirmation.open, "A close request did not cancel starter replacement");
				checkKeptDraft(typedDraft);
				const confirmed = await openReplacement(typedDraft);
				click(dialogButton(confirmed, "Replace"));
				const stagedDraft = draftText();
				check(!confirmed.open && document.activeElement === input && stagedDraft.includes("Find bugs in @file") && !stagedDraft.includes(typedDraft) && savedDraftText() === stagedDraft, "Explicit Replace did not replace and persist the draft with the starter");
				expectPosts();
				const whitespaceDraft = "        \n        ";
				setField(input, whitespaceDraft);
				const whitespaceConfirmation = await openReplacement(whitespaceDraft);
				click(dialogButton(whitespaceConfirmation, "Cancel"));
				check(!whitespaceConfirmation.open, "Cancel left the whitespace draft confirmation open");
				checkKeptDraft(whitespaceDraft);
				check(savedDraftText(otherSession.id) === otherSession.draft, "Starter confirmation changed the saved draft of another session");
				setField(input, typedDraft);
				press(field, "Enter");
				expectPosts({ type: "prompt", requestId: 1, context: { sessionId: "chat-menu-session", generation: 1 }, text: typedDraft, images: [], files: [] });
				break;
			}
			case "prompt-actions": {
				const prompt = [...document.querySelectorAll<HTMLElement>(".msg.user")].find(row => row.textContent?.includes("Compare the second result"));
				check(prompt, "Prompt with multiple paragraphs is not in the transcript");
				const actions = [
					["Restore Checkpoint:", "restoreCheckpoint"], ["Edit & resend from here", "rewindTo"],
					["Fork:", "forkFrom"], ["Copy message", "copy"],
				] as const;
				for (const [label, type] of actions) {
					const control = element<VscodeButton>(`[aria-label^="${label}"]`, prompt);
					control.focus();
					check(document.activeElement === control, `${label} is not keyboard reachable on the prompt`);
					click(control); expectPosts({ type, text: promptText });
				}
				const agentPrompt = element(".msg.user.agent-authored");
				check(visible(agentPrompt) && !agentPrompt.querySelector('[aria-label^="Restore Checkpoint:"], [aria-label^="Edit & resend from here"], [aria-label^="Fork:"]'), "Agent-authored prompt offered user-only history actions");
				break;
			}
			case "transcript-links": {
				event({ type: "message_end", messageId: "paths", message: { role: "user", content: "Open src/main.ts:12:4 or src/missing.ts" } });
				await updated();
				const bubble = element(".msg.user .bubble");
				const request = posts[0];
				check(request?.type === "resolvePaths" && !bubble.querySelector('[role="link"]'), "The transcript offered a path as a link before resolving it");
				expectPosts({ type: "resolvePaths", reqId: request.reqId, candidates: ["src/main.ts", "src/missing.ts"] });
				send({ type: "pathsResolved", reqId: request.reqId, resolved: { "src/main.ts": "/project/src/main.ts" } });
				const pathLink = element('[role="link"]', bubble);
				check(visible(pathLink) && pathLink.textContent === "src/main.ts:12:4" && bubble.querySelectorAll('[role="link"]').length === 1 && bubble.textContent?.includes("src/missing.ts"), "Resolved path lost its position or an unresolved path became actionable");
				pathLink.focus();
				check(document.activeElement === pathLink && press(pathLink, "Enter").defaultPrevented, "The resolved file link was not keyboard operable");
				expectPosts({ type: "openFile", path: "/project/src/main.ts", line: 12, column: 4 });
				break;
			}
			case "citation-refresh": {
				async function prompt(id: string, text: string): Promise<HTMLElement> {
					event({ type: "message_end", messageId: id, message: { role: "user", content: text } });
					await updated();
					return element(`[data-row-key="root:${id}"] .bubble`);
				}
				function expectResolution(...candidates: string[]): number {
					const request = posts[0];
					check(request?.type === "resolvePaths", `No resolution request for ${candidates.join(", ")}`);
					expectPosts({ type: "resolvePaths", reqId: request.reqId, candidates });
					return request.reqId;
				}
				const file = "docs/x.md";
				const miss = "src/late.ts";
				const drive = String.raw`D:\work\main.ts`;
				const share = String.raw`\\server\build$\src\main.ts`;
				const decoy = String.raw`src\main.ts`;
				const spacedShare = String.raw`\\server\share\release notes.md`;
				const makefile = String.raw`D:\work\build.d\Makefile`;
				const first = await prompt("first-citation", `Read ${file}#L7 and \`${file}#L7\`, compare ${drive}:2:4 with main.ts, and see ${share}#L7, \`${share}#L7\`, \`${decoy}\`, \`${spacedShare}#L8\`, ${makefile}#L9 and \`${miss}\`.`);
				const initial = expectResolution(file, drive, "main.ts", share, decoy, spacedShare, makefile, miss);
				check(!first.querySelector('[role="link"]'), "A citation was actionable before path resolution");
				send({ type: "pathsResolved", reqId: initial, resolved: {
					[file]: `/project/${file}`, [drive]: drive, "main.ts": "/project/main.ts", [share]: share, [decoy]: "/project/src/main.ts", [spacedShare]: spacedShare, [makefile]: makefile,
				} });
				expectPosts();
				const anchorLinks = [...first.querySelectorAll<HTMLElement>('[role="link"]')].filter(link => link.textContent === `${file}#L7`);
				check(anchorLinks.length === 2, "Plain and inline citations did not retain the whole line locator");
				click(anchorLinks[0]);
				anchorLinks[1].focus();
				check(active() === anchorLinks[1] && press(anchorLinks[1], "Enter").defaultPrevented, "Inline citation was not keyboard operable");
				expectPosts({ type: "openFile", path: `/project/${file}`, line: 7 }, { type: "openFile", path: `/project/${file}`, line: 7 });
				const pathLinks = [...first.querySelectorAll<HTMLElement>('[role="link"]')];
				const uncLinks = pathLinks.filter(link => link.textContent === `${share}#L7`);
				check(uncLinks.length === 2, "Plain and inline UNC text did not both retain the hidden share and line locator");
				click(uncLinks[0]);
				uncLinks[1].focus();
				check(active() === uncLinks[1] && press(uncLinks[1], "Enter").defaultPrevented, "The inline UNC path was not keyboard operable");
				expectPosts({ type: "openFile", path: share, line: 7 }, { type: "openFile", path: share, line: 7 });
				const workspaceFile = pathLinks.find(link => link.textContent === decoy);
				check(workspaceFile, "The same-named workspace file was not independently resolved");
				click(workspaceFile);
				expectPosts({ type: "openFile", path: "/project/src/main.ts" });
				for (const [text, path, line, column] of [
					[`${drive}:2:4`, drive, 2, 4], [`${spacedShare}#L8`, spacedShare, 8, undefined], [`${makefile}#L9`, makefile, 9, undefined],
				] as const) {
					const link = pathLinks.find(link => link.textContent === text);
					check(link, `The Windows citation ${text} was split or shadowed by a workspace file`);
					click(link);
					expectPosts({ type: "openFile", path, line, column });
				}
				function firstMissIsInert(): void {
					check(first.textContent?.includes(miss) && ![...first.querySelectorAll('[role="link"]')].some(link => link.textContent === miss), "The initial miss stopped being inert");
				}
				firstMissIsInert();
				const next = await prompt("second-citation", `Read ${miss}#L3 now.`);
				const retry = expectResolution(miss);
				send({ type: "pathsResolved", reqId: initial, resolved: {} });
				check(!next.querySelector('[role="link"]'), "An earlier reply settled the retry");
				expectPosts();
				send({ type: "pathsResolved", reqId: retry, resolved: { [miss]: `/project/${miss}` } });
				const late = element<HTMLElement>('[role="link"]', next);
				check(late.textContent === `${miss}#L3`, "The fresh citation lost its locator");
				click(late);
				late.focus();
				check(active() === late && press(late, "Enter").defaultPrevented, "The fresh citation was not keyboard operable");
				expectPosts({ type: "openFile", path: `/project/${miss}`, line: 3 }, { type: "openFile", path: `/project/${miss}`, line: 3 });
				firstMissIsInert();

				const handoff = "src/handoff.ts";
				await prompt("before-cwd-change", `See ${handoff}.`);
				const oldCwdRequest = expectResolution(handoff);
				send({ type: "meta", meta: { ...meta, cwd: "/new-worktree" } });
				const moved = await prompt("after-cwd-change", `See ${file}#L2 and ${handoff}.`);
				const newCwdRequest = expectResolution(file, handoff);
				send({ type: "pathsResolved", reqId: oldCwdRequest, resolved: { [handoff]: `/project/${handoff}` } });
				check(!moved.querySelector('[role="link"]'), "A reply or cached hit from the old working directory was reused");
				send({ type: "pathsResolved", reqId: newCwdRequest, resolved: { [file]: `/new-worktree/${file}`, [handoff]: `/new-worktree/${handoff}` } });
				const movedLinks = [...moved.querySelectorAll<HTMLElement>('[role="link"]')];
				check(movedLinks.length === 2, "The new working directory did not resolve both citations");
				for (const link of movedLinks) click(link);
				expectPosts({ type: "openFile", path: `/new-worktree/${file}`, line: 2 }, { type: "openFile", path: `/new-worktree/${handoff}` });
				break;
			}
			case "citation-remount": {
				const file = "src/late.ts";
				const citation = `${file}#L7`;
				const original = { role: "user", messageId: "retained-citation", content: `Open ${citation}.` };
				const selector = '[data-row-key="root:retained-citation"] .bubble';
				event({ type: "message_end", messageId: original.messageId, message: original });
				await updated();
				const first = element(selector);
				const initial = posts[0];
				check(initial?.type === "resolvePaths", "The initial citation did not request resolution");
				expectPosts({ type: "resolvePaths", reqId: initial.reqId, candidates: [file] });
				send({ type: "pathsResolved", reqId: initial.reqId, resolved: {} });
				expectPosts();
				const later = Array.from({ length: 60 }, (_, index) => ({ role: "user", messageId: `later-${index}`, content: `Later retained prompt ${index}` }));
				send({ type: "reset", conversationId: context.sessionId, messages: [original, ...later], state, changes: [], diffGeneration: 0, inlineDiffSources: [], inflight: null, runningTools: [], presentation: { statuses: {}, widgets: {} }, subagents: [] });
				await updated();
				click(element('[aria-label="Jump to latest"]'));
				await updated();
				check(!first.isConnected, "The old citation did not leave the virtual transcript window on replay");
				expectPosts();
				const jumpStart = element('[aria-label="Jump to start"]');
				click(jumpStart);
				await updated();
				const remounted = element(selector);
				check(remounted !== first && remounted.textContent?.includes(citation) && !remounted.querySelector('[role="link"]'), "The remounted miss did not remain inert");
				expectPosts();
				const follow = element('[aria-label="Follow output"]');
				if (follow.getAttribute("aria-pressed") === "false") click(follow);
				await updated();
				event({ type: "message_end", messageId: "fresh-citation", message: { role: "user", content: `Now open ${citation}.` } });
				await updated();
				const retry = posts[0];
				check(retry?.type === "resolvePaths", "The same citation in a fresh message did not recheck the file");
				expectPosts({ type: "resolvePaths", reqId: retry.reqId, candidates: [file] });
				send({ type: "pathsResolved", reqId: retry.reqId, resolved: { [file]: `/project/${file}` } });
				click(element('[data-row-key="root:fresh-citation"] .bubble [role="link"]'));
				expectPosts({ type: "openFile", path: `/project/${file}`, line: 7 });
				click(jumpStart);
				await updated();
				check(!element(selector).querySelector('[role="link"]'), "A later successful check promoted the old missed citation on remount");
				break;
			}
			case "edit-path-links": {
				const drive = String.raw`D:\work\main.ts`;
				const share = String.raw`\\server\share\main.ts`;
				const targets = [
					[drive, drive],
					[share, share],
					["./src/main.ts", "/project/src/main.ts"],
					["/other/main.ts", "/other/main.ts"],
					["~/src/main.ts", "/home/test/src/main.ts"],
				];
				for (const [index, [path, absolute]] of targets.entries()) {
					const toolCallId = `local-edit-${index}`;
					event({ type: "tool_execution_start", toolCallId, toolName: "edit", args: { path } });
					const details = { path, firstChangedLine: 2, diff: ["-2|old text", "+2|new text"].join("\n") };
					event({ type: "tool_execution_end", toolCallId, toolName: "edit", result: { content: [], details } });
					await updated();
					const card = element<HTMLDetailsElement>(`details[data-tool-call-id="${toolCallId}"]`);
					const header = element(":scope > summary .file-link", card);
					click(header);
					header.focus();
					check(active() === header && press(header, "Enter").defaultPrevented, `The ${path} edit header was not operable with Enter`);
					expectPosts({ type: "openFile", path: absolute }, { type: "openFile", path: absolute });
					if (!card.open) {
						const { promise: opened, resolve } = Promise.withResolvers<void>();
						card.addEventListener("toggle", () => resolve(), { once: true });
						click(element(":scope > summary", card));
						await opened;
					}
					click(element(".file-head .file-link", card));
					expectPosts({ type: "openFile", path: absolute, line: 2 });
				}
				break;
			}
			case "side-question-links": {
				function openAnswer(file: string, root: ParentNode = document): void {
					const request = posts[0];
					check(request?.type === "resolvePaths", `The settled answer did not resolve ${file}`);
					expectPosts({ type: "resolvePaths", reqId: request.reqId, candidates: [file] });
					const path = `/project/${file}`;
					send({ type: "pathsResolved", reqId: request.reqId, resolved: { [file]: path } });
					const link = element('.btw-answer [role="link"]', root);
					check(link.textContent === `${file}:12`, "The settled answer lost its line citation");
					click(link);
					link.focus();
					check(active() === link && press(link, "Enter").defaultPrevented, "The settled answer link was not keyboard operable");
					expectPosts({ type: "openFile", path, line: 12 }, { type: "openFile", path, line: 12 });
				}
				const live = { id: "live-btw", question: "Where?", status: "running", evidence: "src/raw.ts" };
				event({ type: "btw_record", record: live });
				event({ type: "btw_delta", recordId: live.id, delta: "See src/main.ts:12." });
				await updated();
				check(!document.querySelector('.btw-answer [role="link"]'), "A streaming answer became actionable");
				expectPosts();
				event({ type: "btw_record", record: { id: live.id, status: "complete" } });
				await updated();
				openAnswer("src/main.ts");

				const firstFollowUp = { id: "first-follow-up", question: "Where is the new file?", status: "complete", answer: "See src/late.ts:12." };
				event({ type: "btw_record", record: { id: live.id, followUps: [firstFollowUp] } });
				await updated();
				const missing = posts[0];
				check(missing?.type === "resolvePaths", "The first follow-up did not resolve its citation");
				expectPosts({ type: "resolvePaths", reqId: missing.reqId, candidates: ["src/late.ts"] });
				send({ type: "pathsResolved", reqId: missing.reqId, resolved: {} });
				expectPosts();
				event({ type: "btw_record", record: { id: live.id, followUps: [firstFollowUp, { ...firstFollowUp, id: "new-follow-up", question: "And now?" }] } });
				await updated();
				openAnswer("src/late.ts", element('.btw-turn[data-turn="2"]'));
				check(!element('.btw-turn[data-turn="1"] .btw-answer').querySelector('[role="link"]'), "The fresh follow-up promoted the previous answer's miss");

				send({ type: "reset", conversationId: "restored-side-questions", messages: [], state, changes: [], diffGeneration: 0, inlineDiffSources: [], inflight: null, runningTools: [], presentation: { statuses: {}, widgets: {} }, subagents: [], runtimeEvents: [
					{ type: "btw_record", record: { id: "replayed-btw", question: "Where in the replay?", status: "complete", answer: "See src/restored.ts:12.", evidence: "src/raw.ts" } },
					{ type: "btw_record", record: { id: "running-btw", question: "Not finished?", status: "running", answer: "Maybe src/unfinished.ts:12." } },
				] });
				await updated();
				openAnswer("src/restored.ts");
				check(!document.querySelector('.btw-turn[data-status="running"] [role="link"], .side-q > details [role="link"]'), "Snapshot promoted a streaming answer or raw evidence to links");
				break;
			}
			case "read-artifact-links": {
				function read(id: string, url: string, shapedUrl: string): void {
					event({ type: "tool_execution_start", toolCallId: id, toolName: "read", args: { path: "docs/readme.md" } });
					event({ type: "tool_execution_end", toolCallId: id, toolName: "read", result: { content: [{ type: "text", text: "Retained output" }], details: { spotlight: { original: { url, shapedUrl } } } } });
				}
				read("spotlight-captures", "local://91.log", "local://92.log");
				read("inert-references", "local://../bad.log", "https://example.invalid/preview");
				await updated();
				expectPosts();
				const card = element<HTMLDetailsElement>('details[data-tool-call-id="spotlight-captures"]');
				if (!card.open) click(element(":scope > summary", card));
				const links = [...card.querySelectorAll<HTMLElement>('.read-artifact [role="link"]')];
				check(links.length === 2, "The Read card did not expose both Spotlight captures");
				for (const [index, url] of ["local://91.log", "local://92.log"].entries()) {
					const link = links[index];
					link.focus();
					check(visible(link) && active() === link && press(link, "Enter").defaultPrevented, "The artifact was not keyboard operable");
					expectPosts({ type: "openLink", url });
					click(element('[title="Copy artifact reference"]', link.parentElement!));
					expectPosts({ type: "copy", text: url });
				}
				const inert = element('details[data-tool-call-id="inert-references"]');
				check(inert.querySelectorAll('.read-artifact code').length === 2 && !inert.querySelector('.read-artifact [role="link"]'), "Unsupported capture references were not retained as inert text");
				break;
			}
			case "attachment-and-voice": {
				const attach = element<VscodeButton>('vscode-button[aria-label="Add context"]');
				const mic = element<VscodeButton>('[aria-label="Start voice mode"]');
				const toggle = element<VscodeButton>('[aria-label="Send options"]');
				click(toggle);
				const sendButton = element<VscodeButton>(".send-draft");
				const immediate = element<HTMLInputElement>('input.send-now[type="radio"]');
				const queue = element<HTMLInputElement>('input.queue-new-task[type="radio"]');
				check(element<VscodeButton>(".send").disabled && sendButton.disabled && immediate.disabled && queue.disabled, "An empty composer offered to send or queue");
				click(toggle);
				click(attach);
				expectPosts();
				mouseDown(element('#composer-completion [role="option"]:first-child'));
				expectPosts({ type: "pickFiles" });
				const pixel = document.createElement("canvas");
				pixel.width = pixel.height = 1;
				const data = pixel.toDataURL("image/png").split(",")[1];
				send({ type: "attachFiles", images: [{ name: "sample.png", mimeType: "image/png", data }], files: [{ name: "brief.txt", path: "/project/brief.txt" }] });
				await updated();
				const tray = element(".attachments");
				check(visible(element('.att-file[title="/project/brief.txt"]', tray)) && document.activeElement === input, "Picked file did not appear and return focus to the composer");
				click(toggle);
				check(!sendButton.disabled && !immediate.disabled && immediate.checked, "Picked file did not enable sending");
				const queueDetail = document.getElementById(queue.getAttribute("aria-describedby") ?? "");
				check(visible(queue) && !queue.disabled && queueDetail && visible(queueDetail) && queueDetail.textContent?.includes("attachments"),
					"Send options did not offer to queue the attachment-only draft with its files and images");
				click(queue);
				check(queue.checked && !immediate.checked && sendButton.textContent === "Queue task", "Selecting the queue did not change the draft action");
				expectPosts();
				click(toggle);
				const image = element<HTMLImageElement>('img[alt="sample.png"]', tray);
				click(image);
				const preview = element('.lightbox[title="Click to close"]');
				check(visible(preview) && element<HTMLImageElement>("img", preview).src === image.src, "Clicking an attached thumbnail did not open the same image at full size");
				click(preview);
				check(!visible(preview) && visible(image), "Closing the attachment preview removed the thumbnail or left the overlay visible");
				click(element('.att-file [aria-label="Remove /project/brief.txt"]', tray));
				const retainedImage = element<HTMLImageElement>('img[alt="sample.png"]', tray);
				click(toggle);
				check(visible(retainedImage) && retainedImage.src === image.src && !tray.textContent?.includes("brief.txt") && !sendButton.disabled, "Removing one attachment changed another or disabled the remaining message");
				click(toggle);
				click(element('.att-image [aria-label="Remove sample.png"]', tray));
				await updated();
				click(toggle);
				check(!tray.querySelector('.att-file, .att-image') && sendButton.disabled && immediate.disabled && queue.disabled, "Removing the last attachment left an empty message sendable");
				click(toggle);
				expectPosts();
				click(mic); expectPosts({ type: "command", name: "voiceStart" });
				event({ type: "live_phase", phase: "listening" });
				await updated();
				const mute = element<VscodeButton>('.voicebar [title="Mute or unmute the microphone"]');
				check(mute.textContent === "Mute", "Listening voice session did not offer Mute");
				click(mute); expectPosts({ type: "command", name: "voiceMute" });
				event({ type: "live_phase", phase: "muted" });
				await updated();
				const unmute = element<VscodeButton>('.voicebar [title="Mute or unmute the microphone"]');
				check(unmute.textContent === "Unmute", "Muted voice session did not offer Unmute");
				click(unmute); expectPosts({ type: "command", name: "voiceMute" });
				click(element('.voicebar [title="End voice mode"]')); expectPosts({ type: "command", name: "voiceStop" });
				send({ type: "meta", meta: { ...meta, status: "stopped" } });
				await updated();
				check(attach.disabled && mic.disabled, "Stopped chat left attachment or voice controls actionable");
				break;
			}
			default: throw new Error(`Unknown scenario ${scenario}`);
		}
		expectPosts();
		const errors = Reflect.get(window, "testErrors") as string[];
		check(!errors.length, `Unhandled browser errors: ${errors.join("; ")}`);
		result.textContent = "PASS";
	} catch (error) { result.textContent = `FAIL: ${error instanceof Error ? error.stack : String(error)}`; }
}

test("chat webview menus and actions in Chromium", async t => {
	const executable = chromium();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-chat-menus-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	copyBrowserWebview(dir);
	fs.copyFileSync(path.resolve("src/webview/style.css"), path.join(dir, "webview.css"));
	fs.writeFileSync(path.join(dir, "assertions.js"), `(${browserAssertions.toString()})(new URLSearchParams(location.search).get("scenario"));\n`);
	const html = [
		"<!doctype html>",
		'<meta charset="utf-8">',
		'<link rel="stylesheet" href="webview.css">',
		'<div id="app"></div><pre id="test-result" hidden>PENDING</pre>',
		"<script>",
		"window.testErrors = []; window.testPosts = [];",
		"window.addEventListener('error', event => window.testErrors.push(event.error?.stack || event.message));",
		"window.addEventListener('unhandledrejection', event => window.testErrors.push(event.reason?.stack || String(event.reason)));",
		"window.acquireVsCodeApi = () => ({ postMessage(message) { const detail = structuredClone(message); window.testPosts.push(detail); window.dispatchEvent(new CustomEvent('test-post', { detail })); }, getState() { return window.testState; }, setState(state) { window.testState = state; } });",
		"window.testFrames = new Map(); let frameId = 0;",
		"window.testAnimationFrame = window.requestAnimationFrame.bind(window);",
		"window.requestAnimationFrame = callback => { const id = ++frameId; window.testFrames.set(id, callback); return id; };",
		"window.cancelAnimationFrame = id => window.testFrames.delete(id);",
		"</script>",
		'<script src="webview.js"></script>',
		'<script src="assertions.js"></script>',
		"",
	].join("\n");
	const page = path.join(dir, "index.html");
	fs.writeFileSync(page, html);
	const scenarios = [
		["session-commands", "session actions dispatch the chosen history, execution, account and lifecycle command"],
		["header-shortcuts", "dashboard, board, captured history and redo shortcuts follow reported session state"],
		["review-request", "cancelling one pending question retains Review request focus and Enter returns to the closed Questions toggle"],
		["execution-settings", "acknowledgements refresh the retained Fast and auto-compaction controls without moving focus"],
		["menu-switching", "busy menu Escape preserves the backward draft selection and a second Escape does not interrupt"],
		["assistant-submenus", "Advisor and Skillful submenus expose explicit actions only while connected"],
		["prewalk", "Prewalk offers native arm and disarm actions without submitting or altering the draft"],
		["tool-cards", "the menu and Alt+T toggle all tool cards and reveal their retained output"],
		["model-picker", "model filtering, favorites, keyboard focus and selection retain provider identity"],
		["keyboard-menu-focus", "keyboard menus focus the first Session action or selected Thinking level and refresh preserves focus"],
		["model-list-results", "Model distinguishes pending, empty and failed replies and offers choices after recovery"],
		["picker-layout", "Model and Thinking remain operable at short and narrow viewport edges with Help open"],
		["popup-layout", "completion and exclusive idle and working Send choices stay reachable in a short split without losing draft focus"],
		["permission-and-completion", "permission shortcuts and slash commands honor live completion selection without accepting stale suggestions"],
		["permission-recovery", "the permission error chip can request recovery without unlocking the draft before acknowledgement"],
		["file-completion", "inline paths preserve Unicode and quoted filenames or explain refusal, while Active File stages before a separate Send"],
		["file-picker", "typed @File… and Add context open the picker only on selection, keep the draft, and show wrapping pills"],
		["file-reselection", "replacing an attachment or inline reference preserves its kind and cancel keeps the original draft"],
		["file-reference-pills", "inserted and dropped references show exact removable pills and mixed-quote drops explain refusal"],
		["starter-context", "a starter stages editor context and removing one mention retains the rest of the draft"],
		["starter-replacement", "starter cancellation keeps restored and newly typed drafts, and explicit Replace never sends"],
		["prompt-actions", "prompt row actions target only the selected user message"],
		["transcript-links", "resolved transcript paths open the exact editor position and missing paths remain text"],
		["citation-remount", "replaying and remounting an old citation do not retry its miss or promote it after a later hit"],
		["citation-refresh", "whole citations resolve without shadowing and misses only recheck on a fresh citation"],
		["edit-path-links", "edit headers and final file rows agree on Windows, relative, POSIX and home paths"],
		["side-question-links", "settled side answers resolve citations live and in a restored transcript without scanning raw evidence"],
		["read-artifact-links", "validated Read captures open only on activation and remain copyable"],
		["attachment-and-voice", "attachment selection, image previews and voice controls follow confirmed availability"],
	];
	for (const [scenario, name] of scenarios) {
		await t.test(name, async () => {
			const url = pathToFileURL(page);
			url.searchParams.set("scenario", scenario);
			const profile = path.join(dir, scenario);
			const steps: BrowserStep[] = scenario === "keyboard-menu-focus" ? [
				["enter-session", "Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r", unmodifiedText: "\r" }],
			] : scenario === "picker-layout" ? [
				["short-sidebar", "Emulation.setDeviceMetricsOverride", { width: 360, height: 280, deviceScaleFactor: 1, mobile: false }],
				["narrow-model-sidebar", "Emulation.setDeviceMetricsOverride", { width: 290, height: 280, deviceScaleFactor: 1, mobile: false }],
				["narrow-thinking-sidebar", "Emulation.setDeviceMetricsOverride", { width: 230, height: 280, deviceScaleFactor: 1, mobile: false }],
			] : scenario === "popup-layout" ? [
				["popup-viewport", "Emulation.setDeviceMetricsOverride", { width: 320, height: 500, deviceScaleFactor: 1, mobile: false }],
				["popup-shorter", "Emulation.setDeviceMetricsOverride", { width: 320, height: 190, deviceScaleFactor: 1, mobile: false }],
			] : [];
			const controller = new AbortController();
			const result = readBrowserResult(executable, url.href, profile, "#test-result", { args: ["--allow-file-access-from-files"] });
			const driving = steps.length ? driveBrowser(url.href, profile, steps, controller.signal).catch(error => {
				if (!controller.signal.aborted) throw error;
			}) : undefined;
			const [actual] = await Promise.all([result.finally(() => controller.abort()), driving]);
			assert.equal(actual, "PASS", actual);
		});
	}
});
