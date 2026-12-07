// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Requires Chromium: CHROMIUM_BIN=/path/to/chromium TEST_FILTER=webview-subagent-dom.browser npm run test:unit
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type * as Esbuild from "esbuild";
import type { VscodeButton, VscodeTextfield } from "@vscode-elements/elements";
import type { SubagentPresentationStore } from "../../src/shared/presentation";
import type { TranscriptPageIndex } from "../../src/shared/transcript-page";
import { driveBrowser, readBrowserResult, type BrowserStep } from "../browser-result";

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
	assert.ok(executable, "Chromium is required for this DOM regression; set CHROMIUM_BIN to its executable (no test skip).");
	return executable;
}

/** Runs in a real browser, against main.ts's message listener and scheduled renderer. */
async function browserAssertions(): Promise<void> {
	const result = document.getElementById("test-result")!;
	try {
		function check(condition: unknown, message: string): asserts condition {
			if (!condition) throw new Error(message);
		}
		function element<T extends HTMLElement = HTMLElement>(selector: string): T {
			const found = document.querySelector<T>(selector);
			check(found, `Missing ${selector}`);
			return found;
		}
		const frames = Reflect.get(window, "testFrames") as Map<number, FrameRequestCallback>;
		function flush(): void {
			while (frames.size) {
				const callbacks = [...frames.values()];
				frames.clear();
				for (const callback of callbacks) callback(0);
			}
		}
		function send(data: Record<string, unknown>): void {
			window.dispatchEvent(new MessageEvent("message", { data }));
			flush();
		}
		function event(ev: Record<string, unknown>): void {
			send({ type: "event", ev });
		}
		async function browserStep(step: string): Promise<void> {
			const { promise, resolve } = Promise.withResolvers<void>();
			document.addEventListener("test-browser-step", () => resolve(), { once: true });
			document.documentElement.dataset.browserStep = step;
			await promise;
			flush();
		}
		async function paint(): Promise<void> {
			const frame = Reflect.get(window, "testPaint") as typeof requestAnimationFrame;
			for (let i = 0; i < 2; i++) {
				const { promise, resolve } = Promise.withResolvers<void>();
				frame(() => resolve());
				await promise;
				flush();
			}
		}
		async function open(disclosure: HTMLDetailsElement): Promise<void> {
			if (disclosure.open) return;
			disclosure.querySelector<HTMLElement>(":scope > summary")!.focus();
			await browserStep("Enter");
			check(disclosure.open, "Enter did not open the focused disclosure");
			await paint();
		}
		async function focusButton(button: VscodeButton): Promise<void> {
			await button.updateComplete;
			button.focus();
			check(document.activeElement === button, `Could not focus ${button.textContent}: connected=${button.isConnected}, bounds=${JSON.stringify(button.getBoundingClientRect())}, actual=${document.activeElement?.outerHTML.slice(0, 180)}`);
		}
		const Subagents = Reflect.get(window, "testSubagents") as typeof SubagentPresentationStore;
		const PageIndex = Reflect.get(window, "testPageIndex") as typeof TranscriptPageIndex;
		const pageSize = Reflect.get(window, "testPageSize") as number;
		const posts = Reflect.get(window, "testPosted") as Record<string, unknown>[];
		const childEvent = (id: string, value: Record<string, unknown>) => ({ type: "subagent_event", payload: { id, event: value } });
		const startChild = (id: string, extra?: Record<string, unknown>) => ({ type: "subagent_lifecycle", payload: { id, status: "started", ...extra } });
		const titleSelector = (id: string) => `.transcript > .subagent[data-agent-id="${id}"]`;
		const outputSelector = (id: string) => `.transcript > .task-output-card[data-agent-id="${id}"]`;
		const scopedCard = (id: string) => element<HTMLDetailsElement>(`details[data-tool-call-id="${id}"]`);
		function raw(payload: Record<string, unknown>): void {
			event({ type: "subagent_event", payload: { id: "Worker", event: payload } });
		}
		function message(type: string, timestamp: number, text: string, tool = false): void {
			raw({ type, message: { role: "assistant", timestamp, content: [
				{ type: "text", text },
				...(tool ? [{ type: "toolCall", id: "history", name: "bash", arguments: { command: "print output" } }] : []),
			] } });
		}
		const workerRows = '.transcript > .sa-entry[data-agent-id="Worker"]';
		const history = `${workerRows}[data-entry-id="tool:history"]`;
		const earlierMessage = `${workerRows}[data-entry-id="message:assistant:1"]`;
		event({ type: "tool_execution_start", toolCallId: "parent", toolName: "bash", args: { command: "parent command" } });
		event({ type: "tool_execution_end", toolCallId: "parent", toolName: "bash", result: { content: [{ type: "text", text: "parent output" }] } });
		const parentOutput = element(".transcript > .msg .out");
		event({ type: "tool_execution_start", toolCallId: "root-task", toolName: "task", args: { tasks: [{ name: "Worker" }, { name: "SecondWorker" }] } });
		const launch = element<HTMLDetailsElement>('[data-tool-call-id="root-task"]');
		const launchNames = [...launch.querySelectorAll("summary .task-name-pill")].map(pill => pill.textContent);
		check(launchNames.join(", ") === "Task: Worker, Task: SecondWorker", "Batch launch displays each supplied task name");
		event({ type: "subagent_lifecycle", payload: { id: "Worker", status: "started", agent: "task", parentToolCallId: "root-task" } });
		const worker = element<HTMLDetailsElement>('.subagent[data-agent-id="Worker"]');
		check(!worker.open, "Task launch starts collapsed");
		for (const row of [launch, worker]) {
			const style = getComputedStyle(row);
			check(style.borderTopWidth === "0px" && style.backgroundColor === "rgba(0, 0, 0, 0)", "Task output must not have an outer card");
		}
		const pill = element('.subagent[data-agent-id="Worker"] > summary .task-name-pill');
		check(pill.textContent === "Task: Worker", "Task pill must not include ancestry or depth");
		const pillStyle = getComputedStyle(pill);
		check(pillStyle.borderRadius === "999px" && pillStyle.borderTopStyle === "solid", "Task name retains its outlined pill styling");
		check(pillStyle.color === getComputedStyle(element(".transcript")).color && pillStyle.borderTopColor === pillStyle.color, "Running task pills use the transcript foreground for text and outline");
		const workerHeader = element('.subagent[data-agent-id="Worker"] > summary');
		const duration = element('.subagent[data-agent-id="Worker"] > summary .tool-duration');
		check(!duration.checkVisibility(), "Without upstream elapsed timing, the agent header does not invent a duration");
		event({ type: "subagent_progress", payload: { progress: { id: "Worker", status: "running", durationMs: 750 } } });
		check(duration.checkVisibility() && duration.textContent === "750ms", "Running task progress exposes reported elapsed time while collapsed");
		const summaryBox = workerHeader.getBoundingClientRect();
		const durationBox = duration.getBoundingClientRect();
		check(pill.getBoundingClientRect().right <= durationBox.left && summaryBox.right - durationBox.right <= 12, "Task duration stays at the right edge after the ID pill");
		raw({ type: "tool_execution_start", toolCallId: "nested-task", toolName: "task", args: {} });
		event({ type: "subagent_lifecycle", payload: { id: "NestedWorker", status: "started", agent: "task", parentToolCallId: "nested-task" } });
		check(element('.subagent[data-agent-id="NestedWorker"] > summary .task-name-pill').textContent === "Task: NestedWorker", "Nested task pill must identify only its own task");
		const darkColor = getComputedStyle(pill).color;
		document.documentElement.style.setProperty("--vscode-editor-background", "#ffffff");
		document.documentElement.style.setProperty("--vscode-foreground", "#222222");
		const lightStyle = getComputedStyle(pill);
		check(lightStyle.color !== darkColor && lightStyle.color === getComputedStyle(element(".transcript")).color && lightStyle.borderTopColor === lightStyle.color, "Running task pills follow the current theme foreground");
		document.documentElement.style.removeProperty("--vscode-editor-background");
		document.documentElement.style.removeProperty("--vscode-foreground");
		const longId = "AnUnusuallyLongAgentIdentifierForANarrowSidebar";
		event({ type: "subagent_lifecycle", payload: { id: longId, status: "started", parentToolCallId: "unobserved-tool" } });
		const longAgent = element(`.subagent[data-agent-id="${longId}"]`);
		longAgent.style.width = "220px";
		const longPill = element(`.subagent[data-agent-id="${longId}"] > summary .task-name-pill`);
		check(longPill.textContent === `Task: ${longId}`, "Task name remains visible when the parent tool is unobserved");
		check(longPill.scrollWidth <= longPill.clientWidth, "Long IDs must wrap within a narrow sidebar");
		message("message_end", 1, "Earlier assistant message", true);
		raw({ type: "tool_execution_start", toolCallId: "history", toolName: "bash", args: { command: "print output" } });
		const output = Array.from({ length: 120 }, (_, index) => `output ${index} ${"long line ".repeat(20)}`).join("\n");
		raw({ type: "tool_execution_end", toolCallId: "history", toolName: "bash", result: { content: [{ type: "text", text: output }] } });
		event({ type: "subagent_event", payload: { id: "NestedWorker", event: { type: "message_end", messageId: "nested-first", message: { role: "assistant", content: [{ type: "text", text: "Nested assistant reply" }] } } } });
		const nestedRow = element('.transcript > .sa-entry[data-agent-id="NestedWorker"][data-entry-id="message:assistant:nested-first"]');
		event({ type: "notice", message: "Root event between worker replies" });
		const rootNotice = element(".transcript > .notice");
		const details = element<HTMLDetailsElement>(`${history} details.tool`);
		details.open = true;
		const earlierOutput = element(`${history} .out`);
		earlierOutput.scrollTop = 48;
		earlierOutput.scrollLeft = 32;
		check(earlierOutput.scrollTop === 48 && earlierOutput.scrollLeft === 32, "Fixture must have scrollable tool output");
		const actions = element(`${earlierMessage} .msg-actions`);
		const mutations = new MutationObserver(() => {});
		mutations.observe(element(history), { childList: true, subtree: true });
		mutations.observe(element(earlierMessage), { childList: true, subtree: true });
		message("message_start", 2, "Later");
		// The active assistant need not be the last entry in its owning transcript.
		raw({ type: "notice", message: "Worker notice after the active reply" });
		const launchMutations = new MutationObserver(() => {});
		launchMutations.observe(worker, { attributes: true, childList: true, characterData: true, subtree: true });
		message("message_update", 2, "Later message continues");
		check(element(`${history} .out`) === earlierOutput, "Later tokens replaced historical tool output DOM");
		check(earlierOutput.scrollTop === 48 && earlierOutput.scrollLeft === 32, "Later tokens reset historical output scroll");
		check(details.open, "Later tokens collapsed the reader's tool disclosure");
		check(element(`${earlierMessage} .msg-actions`) === actions, "Later tokens rerendered an unchanged assistant entry");
		check(mutations.takeRecords().length === 0, "Unchanged stream entries must not render or schedule cards");
		mutations.disconnect();
		const laterRow = element(`${workerRows}[data-entry-id="message:assistant:2"]`);
		check(laterRow.querySelector(".md")?.textContent?.includes("Later message continues"), "Changed active message did not render");
		check(launchMutations.takeRecords().length === 0, "Assistant tokens rewrote unchanged task launch metadata");
		const liveMutations = new MutationObserver(() => {});
		liveMutations.observe(laterRow, { attributes: true, childList: true, characterData: true, subtree: true });
		message("message_update", 2, "Later message continues");
		message("message_update", 2, "Later");
		check(liveMutations.takeRecords().length === 0 && launchMutations.takeRecords().length === 0, "Duplicate and buffered prefix snapshots must not rewrite the reply or launch");
		liveMutations.disconnect();
		launchMutations.disconnect();
		const activeReply = { role: "assistant", timestamp: 2, content: [{ type: "text", text: "Later message continues with progress" }] };
		event({ type: "subagent_event", payload: { id: "Worker", progress: { id: "Worker", status: "running", durationMs: 1_250 }, event: { type: "message_update", message: activeReply } } });
		check(String(duration.textContent) === "1s250ms" && laterRow.textContent?.includes("Later message continues with progress"), "Assistant snapshots must still render changed launch metadata alongside reply text");
		raw({ type: "message_update", message: { ...activeReply, content: [
			...activeReply.content,
			{ type: "toolCall", id: "provisional", name: "bash", arguments: { command: "preview command" } },
			{ type: "text", text: "Abandoned continuation" },
		] } });
		const provisional = element(`${workerRows}[data-entry-id="tool:provisional"]`);
		const continuation = element(`${workerRows}[data-entry-id="message:assistant:2:continuation:1"]`);
		check(provisional.nextElementSibling === continuation && continuation.checkVisibility(), "A snapshot adding a tool must project its card before the continuation");
		raw({ type: "message_update", message: { ...activeReply, content: [
			...activeReply.content,
			{ type: "toolCall", id: "provisional", name: "bash", arguments: { command: "corrected preview command" } },
			{ type: "text", text: "Abandoned" },
		] } });
		const earlierOutputHistory = laterRow.querySelector(".message-output-history");
		check(earlierOutputHistory, "The corrected row must disclose its earlier output");
		check(continuation.querySelector(".md > p")?.textContent === "Abandoned" && earlierOutputHistory.textContent?.includes("Abandoned continuation"), "A shorter correction with changed tool arguments must retain earlier output");
		raw({ type: "message_update", message: { ...activeReply, pilotStreamAttempt: 1, content: [{ type: "text", text: "Later retry" }] } });
		check(laterRow.querySelector(".md")?.textContent?.trim() === "Later retry" && !provisional.isConnected && !continuation.isConnected, "A restart must replace the reply and retract the abandoned tool and continuation");
		check(!earlierOutputHistory.isConnected, "A provider restart must clear earlier output from the abandoned attempt");
		check(element(".transcript > .msg .out") === parentOutput, "Subagent updates touched an unrelated parent card");
		const orderedRows = [element(earlierMessage), element(history), nestedRow, rootNotice, laterRow];
		const transcript = element(".transcript");
		const ordered = () => Array.from(transcript.children).filter(row => orderedRows.includes(row as HTMLElement)).every((row, index) => row === orderedRows[index]);
		check(orderedRows.every(row => row.parentElement === transcript && row.checkVisibility()) && ordered(), "Workers' output must interleave with root output by first observation, outside closed launches");
		for (const [row, id] of [[orderedRows[0], "Worker"], [orderedRows[1], "Worker"], [nestedRow, "NestedWorker"], [laterRow, "Worker"]] as const) {
			check(row.querySelector(".task-name-pill")?.textContent === `Task: ${id}`, "Flat entry does not identify its own task");
		}
		check(nestedRow.textContent?.includes("Nested assistant reply") && rootNotice.textContent?.includes("Root event between worker replies"), "Interleaved output lost visible content");

		// Completion corrections must still replace the prior result, even for an already-done tool.
		const toolRow = element(history);
		const summary = element(`${history} details.tool > summary`);
		summary.focus();
		raw({ type: "tool_execution_end", toolCallId: "history", toolName: "bash", result: { content: [{ type: "text", text: "corrected result" }] } });
		const correctedOutput = element(`${history} .out`);
		check(correctedOutput.textContent === "corrected result", "Changed completed tool result did not render");
		check(correctedOutput === earlierOutput, "Changed tool result replaced the persistent output pane");
		check(document.activeElement === summary && ordered(), "A focused tool must keep its position during a correction");
		const held = document.createRange();
		held.selectNodeContents(correctedOutput);
		getSelection()?.removeAllRanges();
		getSelection()?.addRange(held);
		summary.blur();
		flush();
		check(ordered() && getSelection()?.toString() === "corrected result", "Selected tool output moved after focus left");
		getSelection()?.removeAllRanges();
		document.dispatchEvent(new Event("selectionchange"));
		flush();
		orderedRows.splice(1, 1);
		orderedRows.push(toolRow);
		check(ordered() && details.open, "The corrected tool did not move after intervening rows with its disclosure intact");

		// A changing partial result and its final result must also reach the production card renderer.
		const active = `${workerRows}[data-entry-id="tool:active"]`;
		raw({ type: "tool_execution_start", toolCallId: "active", toolName: "bash", args: { command: "active command" } });
		raw({ type: "tool_execution_update", toolCallId: "active", partialResult: { content: [{ type: "text", text: "partial" }] } });
		check(element(`${active} .out`).textContent === "partial", "Partial tool result did not render");
		raw({ type: "tool_execution_end", toolCallId: "active", toolName: "bash", result: { content: [{ type: "text", text: "finished" }] } });
		check(element(`${active} .out`).textContent === "finished", "Final tool result did not render");
		const activePane = element(`${active} .tool-output`);
		raw({ type: "tool_execution_update", toolCallId: "active", partialResult: { content: [{ type: "text", text: "stale partial" }] } });
		check(element(`${active} .tool-output`) === activePane && activePane.textContent?.includes("finished"), "Stale update regressed a settled tool");

		raw({ type: "tool_execution_end", toolCallId: "history", toolName: "bash", result: { content: [{ type: "text", text: "corrected result" }] } });
		check(toolRow.compareDocumentPosition(element(active)) & Node.DOCUMENT_POSITION_FOLLOWING, "Duplicate terminal evidence moved the corrected tool again");
		event({ type: "subagent_lifecycle", payload: { id: "Worker", status: "completed", result: { output: "Final delivery", durationMs: 3_250 } } });
		check(String(duration.textContent) === "3s" && duration.checkVisibility(), "Measured final task duration supersedes earlier progress and omits milliseconds");
		check(!worker.open && details.open && orderedRows.every(row => row.parentElement === transcript && row.checkVisibility()) && ordered(), "Completion moved or collapsed existing output");
		const deliveryEntries = [...document.querySelectorAll(workerRows)].filter(row => row.querySelector(".sa-entry-content")?.textContent?.includes("Final delivery"));
		check(deliveryEntries.length === 1, "Final delivery must render once");
		const deliveryContent = deliveryEntries[0].querySelector(".sa-entry-content")!;
		const deliveryNode = deliveryContent.firstChild;
		check(deliveryNode && deliveryContent.textContent?.includes("Final delivery"), "Final delivery did not render");
		event({ type: "subagent_progress", payload: { progress: { id: "Worker", status: "completed", toolCount: 2 } } });
		check(deliveryContent.firstChild === deliveryNode && deliveryNode.isConnected, "Unchanged final delivery was rerendered");
		check(element(`${history} .out`) === correctedOutput, "Later progress rerendered corrected historical tool output");
		worker.open = true;
		const rootMessage = { role: "assistant", timestamp: 99, content: [{ type: "thinking", thinking: "retained thinking" }, { type: "text", text: "Root final" }], usage: { cost: { total: 0.25 } } };
		event({ type: "message_end", messageId: "root-final", message: rootMessage });
		const thinking = element<HTMLDetailsElement>(".transcript > .msg.assistant:not(.sa-entry) .thinking");
		thinking.open = true;
		const range = document.createRange();
		range.selectNodeContents(correctedOutput);
		getSelection()?.removeAllRanges();
		getSelection()?.addRange(range);
		const reset = { type: "reset", conversationId: "same", messages: [rootMessage], subagents: [], state: null, changes: [], diffGeneration: 0, inlineDiffSources: [], inflight: null, runningTools: [], presentation: { statuses: {}, widgets: {} } };
		// Reconcile identical snapshots without moving existing launch and output rows or replacing reader state.
		window.dispatchEvent(new MessageEvent("message", { data: { ...reset, conversationId: undefined } }));
		flush();
		const boundThinking = element<HTMLDetailsElement>(".thinking");
		boundThinking.open = true;
		window.dispatchEvent(new MessageEvent("message", { data: { ...reset, conversationId: undefined } }));
		flush();
		check(element(".thinking") === boundThinking && boundThinking.open, "Same-conversation reset replaced expanded thinking");
		check(element('.subagent[data-agent-id="Worker"]') === worker && worker.open, "Reconnect replaced or collapsed an opened task launch");
		check(element(`${history} details.tool`) === details && details.open, "Reconnect replaced expanded historical tool");
		check(element(`${history} .out`) === correctedOutput && ordered(), "Reconnect replaced or moved historical output");
		check(getSelection()?.toString() === "corrected result", "Reconnect discarded text selection in unchanged output");
		check(duration.checkVisibility() && String(duration.textContent) === "3s", "Reconnect preserves elapsed task duration");

		function assistantFrame(id: string, type: string, content: Record<string, unknown>[], messageId = "badge-thinking") {
			return { type: "subagent_event", payload: { id, event: { type, messageId, message: { role: "assistant", content, metadata: { signal: "retained" } } } } };
		}
		const thoughtRows = '.transcript > .sa-entry[data-entry-id="message:assistant:badge-thinking"]';
		const first = `${thoughtRows}[data-agent-id="NestedWorker"]`;
		const second = `${thoughtRows}[data-agent-id="SecondWorker"]`;
		const inline = ".thinking:not(.hidden) > summary > .thinking-label + .task-name-pill.thinking-task-pill";
		const thinkingBlocks = (text: string) => [
			{ type: "thinking", thinking: "" }, { type: "redactedThinking" }, { type: "thinking", thinking: text },
			{ type: "text", text: "" }, { type: "thinking", thinking: "Next idea" },
		];
		event(assistantFrame("NestedWorker", "message_start", thinkingBlocks("First thought")));
		const firstRow = element(first);
		const firstHeader = element(`${first} > .sa-entry-label`);
		const firstDetails = element<HTMLDetailsElement>(`${first} .thinking:not(.hidden)`);
		const firstBadge = element(`${first} ${inline}`);
		check(firstBadge.parentElement === firstDetails.firstElementChild && firstBadge.textContent === "Task: NestedWorker", "Only the first visible Thinking summary gets its own task badge");
		check(firstHeader.hidden && firstRow.querySelectorAll(".task-name-pill").length === 1, "Thinking-only output keeps a single inline task badge");
		check(!Array.from(firstRow.querySelectorAll("summary")).some(summary => summary.textContent === "Additional message evidence"), "Top-level assistant metadata must not create a transcript disclosure");
		firstDetails.open = true;
		const secondFrame = assistantFrame("SecondWorker", "message_end", [{ type: "thinking", thinking: "Parallel thought" }]);
		event(secondFrame);
		const secondRow = element(second);
		const secondBadge = element(`${second} ${inline}`);
		const secondDetails = element<HTMLDetailsElement>(`${second} .thinking`);
		check(secondBadge.textContent === "Task: SecondWorker" && secondRow.querySelectorAll(".task-name-pill").length === 1, "An interleaved Thinking row must show its own task badge once");
		secondDetails.open = true;
		const summaryMutations = new MutationObserver(() => {});
		summaryMutations.observe(firstBadge.parentElement!, { childList: true });
		event(assistantFrame("NestedWorker", "message_update", thinkingBlocks("First thought continues")));
		check(element(`${first} ${inline}`) === firstBadge && element(`${first} .thinking:not(.hidden)`) === firstDetails && firstDetails.open, "Thinking tokens must preserve the existing badge and expanded disclosure");
		check(firstDetails.querySelector(".md")?.textContent?.trim() === "First thought continues" && summaryMutations.takeRecords().length === 0, "Thinking tokens update the body without moving the badge");
		summaryMutations.disconnect();
		event(assistantFrame("NestedWorker", "message_update", [...thinkingBlocks("First thought continues"), { type: "text", text: "Prose arrives" }]));
		check(firstBadge.parentElement === firstHeader && !firstHeader.hidden && !firstBadge.classList.contains("thinking-task-pill") && firstDetails.open, "Mixed Thinking and prose returns the existing badge to its row header without collapsing Thinking");
		event(assistantFrame("NestedWorker", "message_update", thinkingBlocks("Revised thought")));
		check(element(`${first} ${inline}`) === firstBadge && firstHeader.hidden && firstDetails.open, "A thinking-only correction returns the badge inline without collapsing Thinking");
		event(assistantFrame("NestedWorker", "message_end", [{ type: "text", text: "Final prose" }]));
		check(!firstDetails.isConnected && firstBadge.parentElement === firstHeader && !firstHeader.hidden && !firstBadge.classList.contains("thinking-task-pill"), "Replacing the Thinking disclosure with prose must recover the same badge");
		const thoughtOrder = [...transcript.querySelectorAll(thoughtRows)];
		check(thoughtOrder.length === 2 && thoughtOrder[0] === firstRow && thoughtOrder[1] === secondRow && element(`${second} ${inline}`) === secondBadge && secondDetails.open, "Updates must not move interleaved rows or affect the other task's Thinking disclosure");
		raw({ type: "message_end", messageId: "badge-diagnostic", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "Diagnostic only" } });
		const diagnostic = `${workerRows}[data-entry-id="message:assistant:badge-diagnostic"]`;
		check(element(`${diagnostic} > .sa-entry-label > .task-name-pill`).checkVisibility() && element(`${diagnostic} .msg-error`).checkVisibility(), "Diagnostic-only rows keep their task badge in the header");

		const summaryBlock = { type: "thinking", thinking: "**Fixing retry wrappers.**", summary: true, duration: 0 };
		event(assistantFrame("SecondWorker", "message_start", [summaryBlock], "duration-summary"));
		const compactRow = element('.sa-entry[data-agent-id="SecondWorker"][data-entry-id="message:assistant:duration-summary"]');
		const compactCard = compactRow.querySelector<HTMLElement>("div.thinking-summary");
		const compactHeading = compactCard?.querySelector<HTMLElement>(":scope > div.thinking-summary-heading");
		check(compactHeading && compactHeading.checkVisibility() && compactHeading.textContent?.startsWith("Thinking · Fixing retry wrappers.") && compactHeading.querySelector(".task-name-pill")?.textContent === "Task: SecondWorker", "A live task summary must show the provider text with one prefix and its task badge");
		check(compactRow.querySelectorAll(".task-name-pill").length === 1 && !compactRow.querySelector("details, summary, button, vscode-button, [role=button], .card-icon"), "Duration alone must not create a disclosure, copy control, or decorative icon");
		check(compactHeading.tabIndex === 0 && compactHeading.title === "Reported duration: 0", "A static zero duration must be reachable by keyboard with its exact reported value");
		check(getComputedStyle(compactHeading, "::before").content === "none" && getComputedStyle(compactHeading, "::after").content === "none", "The unfocused static heading must have neither a chevron nor an inline hint");
		compactHeading.focus();
		check(compactHeading.matches(":focus-visible") && getComputedStyle(compactHeading, "::after").content.includes("Reported duration: 0"), "Keyboard focus must expose the exact inline duration hint");
		compactHeading.blur();

		event({ type: "message_end", messageId: "root-provider-summary", message: { role: "assistant", content: [summaryBlock] } });
		const rootSummary = element(".transcript > .msg.assistant:not(.sa-entry) div.thinking-summary > div.thinking-summary-heading");
		check(rootSummary.textContent === "Thinking · Fixing retry wrappers." && rootSummary.title === compactHeading.title && rootSummary.tabIndex === 0, "Retained root duration-only reasoning must use the same static treatment");

		const plainSummary = { type: "thinking", thinking: "**No extra details.**", summary: true, signature: "ignored-opaque-signature" };
		event(assistantFrame("SecondWorker", "message_start", [plainSummary], "plain-summary"));
		const plainRow = element('.sa-entry[data-agent-id="SecondWorker"][data-entry-id="message:assistant:plain-summary"]');
		const plainHeading = plainRow.querySelector<HTMLElement>("div.thinking-summary-heading");
		check(plainHeading?.querySelector(".thinking-summary-headline")?.textContent === "No extra details." && plainHeading.tabIndex === -1 && !plainHeading.hasAttribute("tabindex") && !plainHeading.hasAttribute("title"), "A plain summary preserves punctuation without creating an unnecessary tab stop or hint");
		check(!plainRow.querySelector("details, summary, button, vscode-button, [role=button], .card-icon") && !plainRow.textContent?.includes("ignored-opaque-signature"), "Opaque-only metadata must not create a disclosure or decorate the static row");
		for (const duration of [-1, "1"]) {
			event(assistantFrame("SecondWorker", "message_update", [{ ...plainSummary, duration }], "plain-summary"));
			const detail = plainRow.querySelector<HTMLDetailsElement>("details");
			check(detail && !plainRow.querySelector(".thinking-summary-duration"), "Unexpected duration values are provider data, not elapsed time");
			if (!detail.open) {
				const toggled = Promise.withResolvers<void>();
				detail.addEventListener("toggle", () => toggled.resolve(), { once: true });
				detail.open = true;
				await toggled.promise;
			}
			check(JSON.parse(detail.querySelector("pre")!.textContent!).duration === duration, "Preserve the supplied provider value and its type");
		}
		const providerNote = "Provider note without extra summary lines";
		event(assistantFrame("SecondWorker", "message_update", [{ ...plainSummary, providerNote }], "plain-summary"));
		const fieldsOnly = plainRow.querySelector<HTMLDetailsElement>("details.thinking-summary");
		const fields = fieldsOnly?.querySelector(".thinking-summary-metadata");
		check(fieldsOnly?.open && fields?.checkVisibility() && fields.textContent?.includes(providerNote) && !fieldsOnly.querySelector(".thinking-summary-line"), "Readable provider fields alone must keep the existing disclosure open without manufacturing a body line");
		event(assistantFrame("SecondWorker", "message_end", [plainSummary, { type: "text", text: "Final reply" }], "plain-summary"));
		check(plainRow.querySelector<HTMLElement>(".thinking-summary-heading")?.textContent === "Thinking · No extra details." && plainRow.innerText.includes("Final reply") && plainRow.innerText.split("Task: SecondWorker").length === 2, "A mixed summary and reply must keep the prefixed headline and move the single task label out of it");
		check(!plainRow.querySelector("summary"), "With the metadata removed, the task summary must lose the disclosure again");

		const coldReplay = { ...reset, conversationId: "cold-task-replay", subagents: [
			{ type: "subagent_progress", payload: { id: "Worker", progress: { id: "Worker", status: "completed" }, result: { output: "Final delivery", durationMs: 3_250 } } },
			secondFrame,
		] };
		window.dispatchEvent(new MessageEvent("message", { data: coldReplay }));
		flush();
		const replayedDuration = element('.subagent[data-agent-id="Worker"] > summary .tool-duration');
		check(replayedDuration !== duration && replayedDuration.checkVisibility() && replayedDuration.textContent === "3s", "Cold replay uses the retained measured task duration");
		check(element(`${second} ${inline}`).textContent === "Task: SecondWorker" && element(second).querySelectorAll(".task-name-pill").length === 1, "Cold replay puts the single task badge into its Thinking summary");

		const placed = (receipt: number) => ({ transcriptIndex: 1, receipt });
		const line = (id: string, text: string, receipt: number) => ({ id: `message:assistant:${id}`, kind: "message", done: true, placement: placed(receipt), message: { role: "assistant", content: [{ type: "text", text }] } });
		const launchPreview = {
			...line("call-preview", "Before preview", 4), toolPlacements: { shared: placed(6) },
			message: { role: "assistant", content: [{ type: "text", text: "Before preview" }, { type: "toolCall", id: "shared", name: "bash", arguments: { command: "once" } }] },
		};
		const tool = (receipt: number, output: string) => ({ id: "tool:shared", kind: "tool", toolName: "bash", done: true, placement: placed(receipt), result: { content: [{ type: "text", text: output }] } });
		const owner = (id: string, entries: unknown[]) => ({ type: "subagent_progress", payload: { id, transcriptIndex: 1, transcript: { entries, raw: true } } });
		const placedMessages = [
			{ role: "user", content: "Earlier root prompt" },
			{ role: "assistant", messageId: "placed-root", content: "Root between tasks", pilotPlacement: placed(3) },
		];
		const placedReset = { ...reset, conversationId: "placed-replay", messages: placedMessages, subagents: [owner("Other", [line("shared", "Other owner reply", 5), tool(8, "other output")]), owner("Worker", [line("shared", "Worker reply", 2), launchPreview, tool(6, "worker output")])] };
		window.dispatchEvent(new MessageEvent("message", { data: placedReset }));
		flush();
		const byId = (id: string, row: string) => element(`.transcript > [data-agent-id="${id}"][data-entry-id="${row}"]`);
		const workerFirst = byId("Worker", "message:assistant:shared");
		const workerTool = byId("Worker", "tool:shared");
		const otherFirst = byId("Other", "message:assistant:shared");
		const otherTool = byId("Other", "tool:shared");
		const root = Array.from(transcript.children).find(row => row.matches(".assistant:not(.sa-entry)") && row.textContent?.includes("Root between tasks"));
		check(root, "Replay must restore the root assistant");
		const before = (left: Element, right: Element) => !!(left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING);
		check(before(workerFirst, root) && before(root, otherFirst) && before(otherFirst, workerTool) && before(workerTool, otherTool), "Replay must use receipt and recorded preview placement, not snapshot owner order");
		check(workerTool.textContent?.includes("worker output") && otherTool.textContent?.includes("other output"), "Colliding tool IDs must retain their own results");
		window.dispatchEvent(new MessageEvent("message", { data: { ...placedReset, subagents: [placedReset.subagents[0], owner("Worker", [line("shared", "Worker reply", 2), launchPreview, tool(6, "worker output"), line("missed", "Missed while detached", 7)])] } }));
		flush();
		const missed = byId("Worker", "message:assistant:missed");
		check(before(workerTool, missed) && before(missed, otherTool) && byId("Worker", "tool:shared") === workerTool && byId("Other", "tool:shared") === otherTool, "Reconnect must insert known missed rows without moving either owner's mounted tool");

		const recovered = { role: "user", messageId: "recovered-prefix", content: "Recovered root prefix" };
		const liveRoot = { role: "assistant", messageId: "live-root", content: "Live root before tool", pilotPlacement: { transcriptIndex: 0, receipt: 11 } };
		const liveChild = { ...line("after-detached", "Child after detached tool", 13), placement: { transcriptIndex: 1, receipt: 13 } };
		const childFrame = (index: number) => ({ type: "subagent_progress", payload: { id: "PrependWorker", transcriptIndex: index, transcript: { raw: true, entries: [{ ...liveChild, placement: { ...liveChild.placement, transcriptIndex: index } }] } } });
		const firstAttach = { ...reset, conversationId: "rebase-replay", messages: [liveRoot], subagents: [childFrame(1)] };
		window.dispatchEvent(new MessageEvent("message", { data: firstAttach }));
		flush();
		const mountedChild = byId("PrependWorker", liveChild.id);
		const rebasedRoot = { ...liveRoot, pilotPlacement: { ...liveRoot.pilotPlacement, transcriptIndex: 1 } };
		const rebased = {
			...firstAttach,
			messages: [recovered, rebasedRoot],
			subagents: [childFrame(2)],
			runtimeEvents: [{ type: "tool_execution_end", toolCallId: "missed-detached", toolName: "bash", args: { command: "detached" }, pilotPlacement: { transcriptIndex: 2, receipt: 12 }, result: { content: [{ type: "text", text: "Detached tool result" }] } }],
		};
		const rebaseChecks: Array<{ restored: boolean; ordered: boolean; retained: boolean; details: unknown }> = [];
		for (const conversationId of [rebased.conversationId, "cold-rebase-replay"]) {
			window.dispatchEvent(new MessageEvent("message", { data: { ...rebased, conversationId } }));
			flush();
			const prefix = transcript.querySelector<HTMLElement>(':scope > [data-row-key="root:recovered-prefix"]');
			const assistant = transcript.querySelector<HTMLElement>(':scope > [data-row-key="root:live-root"]');
			const cards = document.querySelectorAll('[data-tool-call-id="missed-detached"]');
			const child = transcript.querySelector<HTMLElement>(`:scope > [data-agent-id="PrependWorker"][data-entry-id="${liveChild.id}"]`);
			const tool = cards[0];
			const selection = (node: Element | null | undefined) => {
				if (!(node instanceof HTMLElement)) return null;
				const row = node.closest<HTMLElement>("[data-row-key]");
				return { tag: node.localName, ...node.dataset, rowKey: row?.dataset.rowKey, directRow: node.parentElement === transcript, label: node.textContent?.trim().replace(/\s+/g, " ").slice(0, 100) };
			};
			rebaseChecks.push({
				restored: !!(prefix?.textContent?.includes(recovered.content) && assistant?.textContent?.includes(liveRoot.content) && child && cards.length === 1 && tool?.textContent?.includes("Detached tool result")),
				ordered: !!(prefix && assistant && tool && child && before(prefix, assistant) && before(assistant, tool) && before(tool, child)),
				retained: conversationId !== rebased.conversationId || child === mountedChild,
				details: { conversationId, selected: { prefix: selection(prefix), assistant: selection(assistant), tools: Array.from(cards, selection), child: selection(child) }, rows: Array.from(transcript.querySelectorAll(":scope > [data-row-key]"), selection) },
			});
		}
		const rebaseDetails = JSON.stringify({
			receipts: { root: rebasedRoot.pilotPlacement, detached: rebased.runtimeEvents[0].pilotPlacement, child: liveChild.placement },
			reattachments: rebaseChecks,
		});
		check(rebaseChecks.every(attach => attach.restored), `Rebased attach must restore the prefix, root assistant and single detached result: ${rebaseDetails}`);
		check(rebaseChecks.every(attach => attach.ordered), `Rebased prefix, detached tool and child must appear in receipt order on refresh and cold attach: ${rebaseDetails}`);
		check(rebaseChecks.every(attach => attach.retained), `Same-conversation prepend must retain the mounted child row: ${rebaseDetails}`);
		event({ type: "message_end", messageId: "inline-tool-owner", message: { role: "assistant", content: [
			{ type: "text", text: "Assistant prose stays in place" },
			{ type: "toolCall", id: "inline-tool", name: "bash", arguments: { command: "inline command" } },
		] } });
		event({ type: "tool_execution_start", toolCallId: "standalone-tool", toolName: "bash", args: { command: "standalone command" } });
		const embedded = element('[data-tool-call-id="inline-tool"]').closest("[data-row-key]");
		const standalone = element('[data-tool-call-id="standalone-tool"]');
		const earlierNotice = "Received before the tool updates";
		const laterNotice = "Received after the tool updates";
		event({ type: "notice", message: earlierNotice });
		const outputFrame = (id: string) => ({ type: "tool_execution_update", toolCallId: id, toolName: "bash", partialResult: { content: [{ type: "text", text: "new output" }] } });
		for (const ev of [outputFrame("standalone-tool"), outputFrame("inline-tool"), { type: "notice", message: laterNotice }]) {
			window.dispatchEvent(new MessageEvent("message", { data: { type: "event", ev } }));
		}
		flush();
		const notices = [...transcript.querySelectorAll(":scope > .notice")];
		const firstNotice = notices.find(row => row.textContent === earlierNotice);
		const secondNotice = notices.find(row => row.textContent === laterNotice);
		check(embedded && embedded.textContent?.includes("Assistant prose stays in place") && firstNotice && secondNotice, "Expected authored row and intervening notices");
		check(before(embedded, firstNotice) && before(firstNotice, standalone) && before(standalone, secondNotice) && standalone.textContent?.includes("new output"),
			"Only the standalone tool should move, and a later receipt in the same frame must follow it");
		const snapshotLines = ["|Area|Observation|", "|---|---|", "|Sidebar|Draft stays visible|"];
		const progressFrame = (lines: string[]) => event({ type: "subagent_progress", payload: { progress: {
			id: "SnapshotWorker", status: "running", requests: 1, recentOutput: lines.slice().reverse(),
		} } });
		progressFrame(snapshotLines);
		const snapshot = element<HTMLDetailsElement>('.transcript > details[data-agent-id="SnapshotWorker"][data-entry-id^="snapshot:"]');
		const snapshotSummary = snapshot.querySelector("summary")!;
		check(!snapshot.open && snapshotSummary.textContent?.includes("Progress snapshot") && snapshotSummary.textContent.includes("Partial"), "Fallback evidence starts collapsed and clearly marked partial");
		snapshotSummary.click();
		const table = snapshot.querySelector("table")!;
		check(table?.checkVisibility() && table.querySelector("tbody td + td")?.textContent === "Draft stays visible", "Opening the snapshot shows the Markdown table in original line order");
		const nextLines = [...snapshotLines, "|Chat|Second progress observation|"];
		progressFrame(nextLines);
		check(snapshot.open && snapshot.querySelector("tbody tr:last-child td + td")?.textContent === "Second progress observation", "A newer tail updates the open snapshot in place");
		const source = snapshot.querySelector<HTMLDetailsElement>(".sa-snapshot-source")!;
		check(!source.open, "The exact source is secondary to formatted content");
		const sourceOpened = Promise.withResolvers<void>();
		source.addEventListener("toggle", () => sourceOpened.resolve(), { once: true });
		source.querySelector("summary")!.click();
		await sourceOpened.promise;
		check(source.querySelector("pre")?.textContent === nextLines.join("\n"), "Source preserves the exact retained Markdown and newlines");
		event({ type: "subagent_lifecycle", payload: { id: "SnapshotWorker", status: "completed", result: { output: "Snapshot worker final delivery" } } });
		const final = element('.task-output-card[data-agent-id="SnapshotWorker"]');
		check(snapshot.open && final.textContent?.includes("Snapshot worker final delivery"), "Final delivery is separate and leaves the snapshot open");

		// A wait receipt has two distinct destinations even when neither is mounted.
		{
			send({ ...reset, conversationId: "retained-wait-navigation", messages: [] });
			transcript.style.cssText = "height: 420px; flex: 0 0 420px;";
			const assignment = "Verify the fallback assignment.";
			event(startChild("WaitTitle"));
			event(startChild("WaitPrompt", { assignment }));
			event(startChild("WaitOnlyPreview"));
			event(childEvent("WaitPrompt", { type: "message_end", messageId: "wait-assignment", message: { role: "user", content: assignment } }));
			const promptSelector = '.transcript > [data-task-assignment-prompt][data-agent-id="WaitPrompt"]';
			check(element(promptSelector).checkVisibility() && !document.querySelector(`${titleSelector("WaitPrompt")}:not([hidden])`), "The assignment must replace its duplicate title in this fixture");
			const delivered = "Native wait delivers the separate result";
			const failure = "The worker reported a distinct diagnostic";
			event({ type: "subagent_lifecycle", payload: { id: "WaitTitle", status: "failed", result: { output: delivered, error: failure } } });
			for (let i = 0; i < pageSize; i++) event({ type: "message_end", messageId: `wait-gap-${i}`, message: { role: "user", content: `Intervening prompt ${i}.` } });
			const envelope = ['<task-result id="WaitTitle" agent="task" status="failed (exit 1)" duration="1.0s">', `<error>${failure}</error>`, "<output>", delivered, "</output>", "</task-result>"].join("\n");
			const job = { id: "wait-title-job", type: "task", status: "failed", label: "Title owner result", agentUrlId: "WaitTitle", resultText: envelope };
			const previewText = "Native wait carries an excerpt, not a confirmed final";
			const preview = ['<task-result id="WaitOnlyPreview" agent="task" status="completed" model="anthropic/claude" fallback="true" duration="1s">', '<preview full-output="agent://WaitOnlyPreview">', previewText, "</preview>", "</task-result>"].join("\n");
			const previewJob = { id: "wait-preview-job", type: "task", status: "completed", label: "Attribution preserved", agentUrlId: "WaitOnlyPreview", resultText: preview };
			const text = ["## Completed (2)", "", ...[job, previewJob].flatMap(value => [`### ${value.id} [task] — ${value.status}`, `Label: ${value.label}`, `Agent: agent://${value.agentUrlId}, history://${value.agentUrlId}`, "Delivery: delivered directly to wait.", "```", value.resultText, "```", ""])].join("\n");
			event({ type: "tool_execution_end", toolCallId: "retained-wait", toolName: "wait", result: { content: [{ type: "text", text }], details: { op: "wait", jobs: [job, previewJob], agents: [{ id: "WaitPrompt" }, { id: "UnknownWaitOwner" }] } } });
			const openWait = async () => {
				transcript.focus({ preventScroll: true });
				await browserStep("End");
				await paint();
				const wait = scopedCard("retained-wait");
				await open(wait);
				return wait;
			};
			const inViewport = (target: HTMLElement) => {
				const bounds = target.getBoundingClientRect();
				const viewport = transcript.getBoundingClientRect();
				return target.checkVisibility() && bounds.top < viewport.bottom && bounds.bottom > viewport.top;
			};
			const wait = await openWait();
			check(wait.innerText.includes("UnknownWaitOwner") && !wait.querySelector('[data-agent-target="UnknownWaitOwner"]'), "Unknown wait targets must remain plain text");
			const waitOutput = element(".tool-wait-output");
			const titleAction = element<VscodeButton>('.tool-rich [data-agent-target="WaitTitle"]');
			await titleAction.updateComplete;
			const follow = element<HTMLButtonElement>(".follow-output");
			if (follow.getAttribute("aria-pressed") === "true") follow.click();
			titleAction.scrollIntoView({ block: "center" });
			transcript.dispatchEvent(new Event("scroll"));
			await paint();
			check(waitOutput.innerText.includes(previewText) && !waitOutput.querySelector('[data-agent-target="WaitOnlyPreview"]'), "An attributed excerpt must stay readable, not become a Delivered output link");
			check(!document.querySelector(titleSelector("WaitTitle")), "The wait title must start retained but unmounted");
			await browserStep("click-retained-title");
			const focusedTitle = element(`${titleSelector("WaitTitle")} > summary`);
			check(document.activeElement === focusedTitle && inViewport(focusedTitle), "Pointer activation did not mount and focus the original task title in the viewport");
			await openWait();
			check(!document.querySelector(promptSelector), "The wait assignment must start retained but unmounted");
			await focusButton(element<VscodeButton>('.tool-rich [data-agent-target="WaitPrompt"]'));
			await browserStep("Enter");
			const focusedPrompt = element(promptSelector);
			check(document.activeElement === focusedPrompt && inViewport(focusedPrompt), "Enter did not mount and focus the visible assignment fallback in the viewport");
			await openWait();
			check(!document.querySelector(outputSelector("WaitTitle")), "The confirmed delivery must also start retained but unmounted");
			const delivery = element<VscodeButton>('.tool-wait-output [data-agent-target="WaitTitle"]');
			check(delivery.textContent?.includes("Delivered output"), "Wait lost the distinct delivery action");
			await focusButton(delivery);
			await browserStep("Enter");
			const focusedDelivery = element(outputSelector("WaitTitle"));
			check(document.activeElement === focusedDelivery && inViewport(focusedDelivery) && focusedDelivery.innerText.includes(delivered), "Delivered output returned to the original task instead of its result");
			transcript.removeAttribute("style");
		}

		// Drive a completed launch nested inside an owner and preserve the reader's active control.
		{
			const conversationId = "nested-launch-receipt";
			const meta = { id: conversationId, cwd: "/project", title: "Nested launch", status: "working", pid: 1, socket: "", createdAt: 0, updatedAt: 0, changedFiles: 0 };
			send({ ...reset, type: "init", conversationId, messages: [], meta, commands: [], pendingUi: [], connected: true, home: "/home/test" });
			const id = "ReceiptChild";
			const parent = "ReceiptParent";
			const call = { toolCallId: "nested-receipt", toolName: "task" };
			const result = (currentTool: string) => ({ content: [{ type: "text", text: "Started background task" }], details: { progress: [{ id, status: "running", currentTool }], async: { jobId: "same-job", type: "task", state: "running" } } });
			event(startChild(parent));
			event(childEvent(parent, { type: "tool_execution_start", ...call, args: { name: id } }));
			event(startChild(id, { parentAgentId: parent, parentToolCallId: call.toolCallId, detached: true }));
			event(childEvent(parent, { type: "tool_execution_end", ...call, result: result("read") }));
			const launch = scopedCard(`${parent}:${call.toolCallId}`);
			await open(launch);
			const linkSelector = `.tool-rich [data-agent-target="${id}"]`;
			const link = element<VscodeButton>(linkSelector);
			check(launch.contains(link) && link.checkVisibility() && link.textContent?.includes("currentTool: read"), "The nested launch receipt did not expose its original child and tool");
			const running = element<HTMLDetailsElement>(".active-tasks");
			check(!running.hidden && running.querySelector(".active-task-list")?.textContent?.includes(id), "The child must start in Background tasks");
			const follow = element<HTMLButtonElement>(".follow-output");
			if (follow.getAttribute("aria-pressed") === "true") follow.click();
			await focusButton(link);
			await paint();
			const viewportTop = link.getBoundingClientRect().top;
			event(childEvent(parent, { type: "tool_execution_update", ...call, partialResult: result("bash") }));
			await paint();
			check(document.activeElement === link && link.textContent?.includes("currentTool: bash") && Math.abs(link.getBoundingClientRect().top - viewportTop) <= 1, "A same-job update lost the focused launch link or moved the paused viewport");
			await browserStep("Enter");
			check(document.activeElement === element(`${titleSelector(id)} > summary`), "Enter on the retained receipt did not reveal the child without re-tabbing");
			event({ type: "subagent_lifecycle", payload: { id, status: "completed" } });
			event({ type: "subagent_progress", payload: { progress: { id, status: "running", currentTool: "stale-read" } } });
			event(childEvent(parent, { type: "tool_execution_update", ...call, partialResult: result("stale-read") }));
			check(running.hidden || !running.querySelector(".active-task-list")?.textContent?.includes(id), "Late launch progress put the completed child back in Background tasks");
			check(launch.open && element(linkSelector).innerText.includes("At launch") && element(linkSelector).innerText.includes("running"), "The receipt must visibly qualify the historical running status");
			await focusButton(element<VscodeButton>(linkSelector));
			await browserStep("Enter");
			const completed = element(`${titleSelector(id)} > summary`);
			check(document.activeElement === completed && completed.querySelector(".card-icon")?.getAttribute("aria-label") === "Completed", "The historical receipt lost its link to the settled child");
		}

		// Submit native wait and async-result messages through the live and cold replay routes.
		for (const route of ["wait", "async-result"]) {
			const id = route === "wait" ? "WaitPreview" : "AsyncPreview";
			const excerpt = `findable-${route}-delivery`;
			const structured = { data: { finding: excerpt } };
			const output = JSON.stringify(structured.data);
			const reason = `Diagnostic for ${id}`;
			const reference = `agent://${id}`;
			const cancelled = route === "wait";
			const status = cancelled ? "cancelled" : "completed";
			const diagnostic = cancelled ? "abort-reason" : "error";
			const envelope = [`<task-result id="${id}" agent="task" status="${status}" model="anthropic/claude" fallback="true" duration="1s">`, '<meta lines="2000" size="20 KB" />', `<${diagnostic}>${reason}</${diagnostic}>`, `<preview full-output="${reference}">`, output, "</preview>", "</task-result>"].join("\n");
			const details = { op: "wait", jobs: [{ id: `${id}-job`, agentUrlId: id, type: "task", status, resultText: envelope, structured }] };
			const waitResult = { toolCallId: "native-wait-preview", toolName: "wait", details, content: [] };
			const notice = { role: "custom", customType: "async-result", display: false, content: ["<system-notice>", `Background job ${id}-job has completed.`, "Resume your work using the result below.", envelope, "</system-notice>"].join("\n"), details: { jobs: [{ jobId: `${id}-job`, agentId: id, type: "task", status, schema: structured }] } };
			for (const replay of [false, true]) {
				const initial = { ...reset, conversationId: `${id}-${replay}`, messages: [], subagents: [] };
				if (replay) send({ ...initial, subagents: [startChild(id)], messages: [cancelled ? { role: "toolResult", ...waitResult } : notice] });
				else {
					send(initial);
					event(startChild(id));
					if (cancelled) event({ type: "tool_execution_end", toolCallId: waitResult.toolCallId, toolName: waitResult.toolName, result: { content: [], details } });
					else event({ type: "message_end", messageId: "native-async-preview", message: notice });
				}
				const rows = () => [...document.querySelectorAll<HTMLElement>(outputSelector(id))].filter(row => row.checkVisibility());
				const preview = rows().find(row => row.querySelector("header")?.textContent?.includes("Preview"));
				check(preview, `${route}: the retained excerpt is not visibly labelled Preview`);
				check(preview.innerText.includes(output) && (preview.innerText.includes(reference) || preview.querySelector(`[data-url="${reference}"]`)?.checkVisibility()), `${route}: the preview must display the excerpt and a separate full-output reference`);
				check(rows().some(row => row.querySelector("header")?.textContent?.includes("Diagnostic") && row.innerText.includes(reason)), `${route}: the diagnostic was lost or mislabeled`);
				const structuredRow = rows().find(row => row.querySelector(".task-output-fields")?.textContent?.includes(excerpt));
				check(structuredRow && structuredRow !== preview, `${route}: preview alone must not suppress matching structured output`);
				const evidence = element<HTMLDetailsElement>(titleSelector(id));
				await open(evidence);
				const raw = element<HTMLDetailsElement>(`${titleSelector(id)} .sa-result-evidence:not([hidden])`);
				await open(raw);
				check(raw.querySelector("pre")?.textContent === envelope, `${route}: exact raw envelope did not survive ${replay ? "replay" : "live delivery"}`);
				if (cancelled) {
					const readable = rows().map(row => row.innerText).join("\n");
					check(readable.split(reason).length === 2, "Cancelled wait repeated its diagnostic as fallback task output");
				}
				event({ type: "subagent_progress", payload: { id, result: { output }, progress: { id, status: "completed" } } });
				check(preview.isConnected && preview.querySelector("header")?.textContent?.includes("Final output") && !structuredRow.checkVisibility(), `${route}: confirmation did not relabel the retained row and suppress its duplicate`);
				const search = element<VscodeTextfield>(".find-input");
				search.value = excerpt;
				document.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
				await paint();
				check(element(".find-status").textContent === "1/1" && preview.querySelector("mark")?.textContent === excerpt, `${route}: Find did not count exactly one confirmed delivery`);
				await browserStep("Escape");
			}
		}

		// Build the actual host roster and page index from the same live events before reopening.
		{
			const pages = new PageIndex("receipt-order");
			const roster = new Subagents([], (frame, changes) => {
				if (changes) pages.updateSubagent(frame, changes);
				else pages.replaceSubagent(frame);
			});
			const user = (messageId: string, content: string) => ({ role: "user", messageId, content });
			const earlier = user("prior-root", "Root prompt before the interleaved tasks");
			send({ ...reset, conversationId: "live-receipt-order", messages: [earlier] });
			const order = () => [...transcript.querySelectorAll<HTMLElement>(`:scope > :is(.subagent,.task-output-card)[data-agent-id^="Placed"]`)].filter(row => row.checkVisibility()).map(row => `${row.dataset.agentId}:${row.matches(".subagent") ? "header" : "output"}`).join(", ");
			for (const [id, state, receipt] of [["PlacedFirst", "started", 1], ["PlacedSecond", "started", 2], ["PlacedSecond", "completed", 3], ["PlacedFirst", "completed", 4]] as const) {
				const placement = { transcriptIndex: 1, receipt };
				const frame = { type: "subagent_lifecycle", payload: { id, status: state, transcriptIndex: 1, placement, ...(state === "started" ? { headerPlacement: placement } : { result: { output: `${id} delivered result` } }) } };
				roster.apply(frame);
				event(frame);
			}
			const liveOrder = order();
			check(liveOrder === "PlacedFirst:header, PlacedSecond:header, PlacedSecond:output, PlacedFirst:output", `Unexpected live order: ${liveOrder}`);
			const roots = [user("recovered-before-tasks", "Recovered earlier prompt"), earlier, ...Array.from({ length: pageSize }, (_, i) => user(`newer-${i}`, `Newer prompt ${i}`))];
			pages.rebuildRoot(roots);
			roster.rebasePlacements(index => index + 1);
			const latest = pages.page(4, null);
			check(latest.before, "The cold reopen must leave the interleaved tasks on an earlier page");
			send({ ...reset, conversationId: "cold-receipt-order", messages: [], transcriptPage: latest });
			check(!order(), "Cold tail mounted the earlier interleaved tasks before paging");
			transcript.focus({ preventScroll: true });
			await browserStep("Home");
			const request = posts.findLast(post => post.type === "requestTranscriptPage" && post.generation === latest.generation && post.direction === "oldest");
			check(request, "Home did not request the earlier transcript page");
			send({ type: "transcriptPage", generation: latest.generation, requestId: request.requestId, page: pages.page(4, null, undefined, "oldest") });
			await paint();
			check(order() === liveOrder, `Cold paged reopen reversed the interleaved task headers and outputs: ${order()}`);
			check(before(element('[data-row-key="root:prior-root"]'), element(titleSelector("PlacedFirst"))), "Rebasing did not keep the prior root prompt before the original header");
			check(element(outputSelector("PlacedFirst")).innerText.includes("PlacedFirst delivered result") && element(outputSelector("PlacedSecond")).innerText.includes("PlacedSecond delivered result"), "The earlier page lost or exchanged the owners' retained output");

			// With one fewer root row, the initial page includes A's output but none of the other task rows.
			pages.rebuildRoot(roots.slice(0, -1));
			const splitTail = pages.page(4, null);
			check(splitTail.before && splitTail.messages.length === pageSize - 1, "The cold tail must split the four interleaved rows after their third receipt");
			const firstPost = posts.length;
			send({ ...reset, conversationId: "split-receipt-order", messages: [], transcriptPage: splitTail });
			const follow = element<HTMLButtonElement>(".follow-output");
			if (follow.getAttribute("aria-pressed") === "true") follow.click();
			transcript.scrollTop = 0;
			transcript.dispatchEvent(new Event("scroll"));
			await paint();
			check(order() === "PlacedFirst:output", `The cold tail must not repeat an earlier task title beside its output: ${order()}`);
			const previousRequest = posts.slice(firstPost).find(post => post.type === "requestTranscriptPage" && post.generation === splitTail.generation && post.before === splitTail.before);
			check(previousRequest, "The earlier transcript page was not requested");
			send({ type: "transcriptPage", generation: splitTail.generation, requestId: previousRequest.requestId, page: pages.page(4, splitTail.before) });
			await paint();
			transcript.focus({ preventScroll: true });
			await browserStep("Home");
			await paint();
			check(order() === liveOrder, `Loading the preceding page changed the cross-page task order: ${order()}`);
			check(element(outputSelector("PlacedFirst")).innerText.includes("PlacedFirst delivered result") && element(outputSelector("PlacedSecond")).innerText.includes("PlacedSecond delivered result"), "Cross-page replay lost or exchanged the owners' retained output");

			for (const paged of [false, true]) {
				const legacy = new Subagents();
				const id = "LegacyTask";
				const conversationId = paged ? "split-legacy-header-index" : "cold-legacy-header-index";
				const legacyDelivery = "Later observed delivery";
				const intervening = user("intervening-legacy-root", "Root prompt between the recorded header and later delivery");
				const prompts = paged ? [earlier, intervening, ...roots.slice(2, -1)] : [earlier, intervening, user("after-legacy-delivery", "Root prompt after the delivery")];
				legacy.prependRecorded(startChild(id, { transcriptIndex: 1 }), false);
				legacy.apply({ type: "subagent_lifecycle", payload: { id, status: "completed", placement: { transcriptIndex: paged ? prompts.length : 2, receipt: 9 }, result: { output: legacyDelivery } } });
				const [retainedLegacy] = legacy.capture();
				const payload = retainedLegacy.payload as Record<string, unknown>;
				const resultPlacement = payload.resultPlacement;
				check(payload.headerPlacement === undefined && resultPlacement && typeof resultPlacement === "object" && "receipt" in resultPlacement && resultPlacement.receipt === 9, "A later observed result must not fabricate a receipt for an older header");
				const legacyPages = new PageIndex(conversationId);
				legacyPages.rebuildRoot(prompts);
				legacyPages.replaceSubagent(retainedLegacy);
				const tail = legacyPages.page(9, null);
				const startPost = posts.length;
				send({ ...reset, conversationId, messages: [], transcriptPage: tail });
				if (paged) {
					check(tail.before && tail.messages.length === pageSize - 1, "The legacy result must share the tail page with exactly 99 root prompts");
					check(element(outputSelector(id)).innerText.includes(legacyDelivery) && !document.querySelector(titleSelector(id)), "The cold tail must show the legacy result without reconstructing the earlier header");
					transcript.focus({ preventScroll: true });
					await browserStep("Home");
					const request = posts.slice(startPost).find(post => post.type === "requestTranscriptPage" && post.direction === "oldest" && post.generation === tail.generation);
					check(request, "Home did not request the page containing the legacy header");
					send({ type: "transcriptPage", generation: tail.generation, requestId: request.requestId, page: legacyPages.page(9, tail.before) });
					await paint();
				}
				const legacyHeader = element(titleSelector(id));
				const interveningRow = element('[data-row-key="root:intervening-legacy-root"]');
				check(legacyHeader.checkVisibility() && before(element('[data-row-key="root:prior-root"]'), legacyHeader) && before(legacyHeader, interveningRow), "The recorded header must keep its earlier root boundary, separate from the observed result receipt");
				if (paged) {
					await browserStep("End");
					await paint();
					const lastPrompt = element(`[data-row-key="root:${prompts.at(-1)?.messageId}"]`);
					check(before(lastPrompt, element(outputSelector(id))), "The legacy result must remain after the final root prompt");
				} else check(before(interveningRow, element(outputSelector(id))), "The observed result must remain after the intervening root prompt");
			}
		}

		{
			const id = "InactiveShell";
			const initial = { ...reset, conversationId: "inactive-shell", messages: [] };
			const roster = new Subagents();
			const call = { toolCallId: "unfinished-shell", toolName: "bash" };
			const partial = "Retained partial shell output";
			send(initial);
			for (const frame of [startChild(id), childEvent(id, { type: "tool_execution_start", ...call, args: { command: "print partial" } }), childEvent(id, { type: "tool_execution_update", ...call, partialResult: { content: [{ type: "text", text: partial }] } })]) {
				roster.apply(frame);
				event(frame);
			}
			let shell = scopedCard(`${id}:${call.toolCallId}`);
			await open(shell);
			const status = () => shell.querySelector("summary .card-icon")?.getAttribute("aria-label");
			check(status() === "Running", "The tool must initially be in flight");
			const reconcile = { type: "subagent_progress", payload: { id, registryInactive: true } };
			roster.apply(reconcile);
			event(reconcile);
			for (const mode of ["reconciled", "late lifecycle completion", "reattached", "reopened"]) {
				if (mode === "late lifecycle completion") {
					const complete = { type: "subagent_lifecycle", payload: { id, status: "completed" } };
					roster.apply(complete);
					event(complete);
					check(element(`${titleSelector(id)} > summary .card-icon`).getAttribute("aria-label") === "Completed", "The lifecycle completion was not reflected on the child");
				} else if (mode !== "reconciled") send({ ...initial, conversationId: mode === "reopened" ? "reopened-inactive-shell" : initial.conversationId, subagents: roster.capture() });
				shell = scopedCard(`${id}:${call.toolCallId}`);
				await open(shell);
				check(status() === "No final result received" && shell.querySelector<HTMLElement>(".tool-outcome")?.checkVisibility() && shell.querySelector(".out")?.textContent === partial, `${mode}: the shell card did not retain and qualify partial output without inventing a tool end`);
			}
			const finalText = `${partial}\nReal late failure`;
			event(childEvent(id, { type: "tool_execution_end", ...call, isError: true, result: { content: [{ type: "text", text: finalText }], details: { exitCode: 23 } } }));
			check(status() === "Error" && shell.querySelector(".out")?.textContent === finalText && shell.innerText.includes("23") && !shell.innerText.includes("No final result received"), "The actual late outcome did not replace the unknown state on the same tool");
		}
		{
			const snapshot = '.task-snapshot-card[data-agent-id="FindSnapshot"]';
			const child = '.sa-entry[data-agent-id="FindChild"][data-entry-id="message:assistant:find-child"]';
			const peer = '.sa-entry[data-agent-id="FindChild"]:has(.irc-body)';
			const literalPeerText = "Peer **literal** &lt;report&gt;";
			const delivery = outputSelector("FindDelivery");
			const targetUrl = "https://example.test/hidden-find-destination";
			transcript.style.cssText = "height: 320px; flex: 0 0 320px;";
			try {
				send({ ...reset, conversationId: "find-child-delivery", messages: [] });
				event(startChild("FindSnapshot"));
				event({ type: "subagent_progress", payload: { progress: { id: "FindSnapshot", status: "running", requests: 1,
					recentOutput: [`[Guide](${targetUrl})`, "", "Open **the settings** now."],
				} } });
				event(startChild("FindChild"));
				event(childEvent("FindChild", { type: "message_end", messageId: "find-child", message: {
					role: "assistant", content: [{ type: "text", text: `Child [R&amp;D report](${targetUrl})` }],
				} }));
				event(childEvent("FindChild", { type: "message_end", messageId: "find-peer", message: {
					role: "user", content: literalPeerText, parentIrc: { from: "Parent", body: literalPeerText },
				} }));
				event(startChild("FindDelivery"));
				event({ type: "subagent_lifecycle", payload: { id: "FindDelivery", status: "completed", result: { output: `Delivered [R&amp;D report](${targetUrl})` } } });
				const selectors = [snapshot, child, delivery, peer];
				const originalRows = selectors.map(selector => element(selector));
				for (let index = 0; index < 60; index++) {
					window.dispatchEvent(new MessageEvent("message", { data: { type: "event", ev: {
						type: "message_end", messageId: `find-tail-${index}`, message: { role: "user", content: `Later prompt ${index}` },
					} } }));
				}
				const tail = '[data-row-key="root:find-tail-59"]';
				const jumpLatest = element('.header [aria-label="Jump to latest"]');
				jumpLatest.click();
				await paint();
				check(originalRows.every(row => !row.isConnected) && document.querySelector(tail), "Find fixture must evict mounted child evidence before searching");

				const search = element<VscodeTextfield>(".find-input");
				const status = element(".find-status");
				const find = async (query: string) => {
					window.getSelection()?.removeAllRanges();
					search.value = query;
					document.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
					for (let frame = 0; frame < 10; frame++) {
						await paint();
						if (status.textContent && !/^(Searching|Showing)/.test(status.textContent)) return;
					}
					throw new Error(`Find did not settle for ${query}`);
				};
				for (const query of [targetUrl, "R&amp;D", "**the settings**", "now. Guide", "Peer literal <report>"]) {
					await find(query);
					check(status.textContent === "No matches" && !document.querySelector(selectors.join(", ")),
						`Source syntax and text across paragraphs must not reveal a row: ${query}`);
				}
				for (const [selector, query, bold] of [
					[snapshot, "the settings now", "the settings"],
					[child, "Child R&D report", ""],
					[delivery, "Delivered R&D report", ""],
					[peer, literalPeerText, ""],
				] as const) {
					check(!document.querySelector(selector), `Row must be offscreen before searching for ${query}`);
					await find(query);
					const restored = element(selector);
					const marks = [...restored.querySelectorAll("mark.current")];
					check(String(status.textContent) === "1/1" && marks.every(mark => mark.checkVisibility()) && marks.map(mark => mark.textContent).join("") === query,
						`Find must reveal and highlight the entire decoded phrase once: ${query}`);
					if (bold) check(restored.querySelector("strong mark.current")?.textContent === bold, "Find must preserve the matched bold formatting");
					else if (selector === peer) check(restored.querySelector(".irc-body mark.current")?.textContent === literalPeerText, "Find must retain literal peer markup and entities");
					else check(restored.querySelector("a mark.current")?.textContent === "R&D report", "Find must highlight the visible label in its link");
					element('.find-bar [aria-label="Close find"]').click();
					jumpLatest.click();
					await paint();
				}
			} finally {
				transcript.removeAttribute("style");
			}
		}
		const errors = Reflect.get(window, "testErrors") as string[];
		check(errors.length === 0, `Production renderer raised errors: ${errors.join("; ")}`);
		result.textContent = "PASS";
	} catch (error) {
		result.textContent = `FAIL: ${error instanceof Error ? error.stack : String(error)}`;
	}
}

test("production subagent DOM preserves retained evidence, navigation, and reader state in live and restored transcripts", async t => {
	const executable = chromium();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-stream-dom-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const { build } = createRequire(import.meta.url)("esbuild") as typeof Esbuild;
	const sources = [
		'import "./src/webview/main";',
		'import { SubagentPresentationStore } from "./src/shared/presentation";',
		'import { TranscriptPageIndex, TRANSCRIPT_PAGE_SIZE } from "./src/shared/transcript-page";',
		'Object.assign(window, { testSubagents: SubagentPresentationStore, testPageIndex: TranscriptPageIndex, testPageSize: TRANSCRIPT_PAGE_SIZE });',
	];
	await build({ stdin: { contents: sources.join("\n"), resolveDir: process.cwd(), loader: "ts" }, outfile: path.join(dir, "webview.js"), bundle: true, platform: "browser", target: "es2022", format: "iife", logLevel: "silent" });
	fs.copyFileSync(path.resolve("src/webview/style.css"), path.join(dir, "webview.css"));
	const html = [
		"<!doctype html>",
		'<meta charset="utf-8">',
		'<link rel="stylesheet" href="webview.css">',
		"<style>:root { --vscode-font-family: sans-serif; --vscode-font-size: 13px; --vscode-foreground: #ddd; --vscode-editor-background: #181818; --vscode-panel-border: #555; --vscode-editorWidget-background: #222; --vscode-charts-orange: #d18616; } .out, .sa-body pre.out { height: 60px; width: 180px; overflow: auto; white-space: pre; } .hidden { display: none; }</style>",
		'<div id="app"></div><pre id="test-result">PENDING</pre>',
		"<script>",
		"window.testErrors = []; window.addEventListener('error', event => window.testErrors.push(event.message));",
		"window.testPosted = []; window.acquireVsCodeApi = () => ({ postMessage(message) { window.testPosted.push(message); }, getState() {}, setState() {} });",
		"window.testFrames = new Map(); let frameId = 0;",
		"window.testPaint = window.requestAnimationFrame.bind(window);",
		"window.requestAnimationFrame = callback => { const id = ++frameId; window.testFrames.set(id, callback); return id; };",
		"window.cancelAnimationFrame = id => window.testFrames.delete(id);",
		"</script>",
		'<script src="webview.js"></script>',
		`<script>(${browserAssertions.toString()})()</script>`,
		"",
	].join("\n");
	const file = path.join(dir, "index.html");
	fs.writeFileSync(file, html);
	// This fixture compares mounted nodes across receipts; keep its short transcript in view.
	const page = pathToFileURL(file).href;
	const profile = path.join(dir, "profile");
	const steps: BrowserStep[] = ([["Enter", 13], ["Home", 36], ["End", 35], ["Escape", 27]] as const).map(([key, windowsVirtualKeyCode]) => [key, "Input.dispatchKeyEvent", {
		type: key === "Enter" ? "keyDown" : "rawKeyDown", key, code: key, windowsVirtualKeyCode,
		...(key === "Enter" ? { text: "\r", unmodifiedText: "\r" } : {}),
	}]);
	steps.push(["click-retained-title", async request => {
		const point = await request("Runtime.evaluate", { expression: `(() => {
			const button = document.querySelector('[data-tool-call-id="retained-wait"] .tool-rich [data-agent-target="WaitTitle"]');
			const viewport = document.querySelector('.transcript');
			const rect = button?.getBoundingClientRect();
			const x = rect ? rect.x + rect.width / 2 : 0, y = rect ? rect.y + rect.height / 2 : 0;
			const hit = document.elementFromPoint(x, y);
			return { x, y, clickable: !!(rect?.width && rect.height && button.contains(hit)),
				bounds: rect?.toJSON(), viewport: viewport?.getBoundingClientRect().toJSON(), scroll: viewport?.scrollTop,
				pinned: button?.closest('[data-row-key]')?.classList.contains('transcript-pinned'), hit: hit?.outerHTML.slice(0, 180) };
		})()`, returnByValue: true }) as { x: number; y: number; clickable: boolean };
		assert.ok(point.clickable, `The retained wait title button must be visible and hit-testable: ${JSON.stringify(point)}`);
		for (const type of ["mousePressed", "mouseReleased"]) await request("Input.dispatchMouseEvent", { type, x: point.x, y: point.y, button: "left", clickCount: 1 });
	}]);
	const controller = new AbortController();
	const browserResult = readBrowserResult(executable, page, profile, "#test-result", { args: ["--window-size=1280,1024"] });
	const driving = driveBrowser(page, profile, steps, controller.signal).catch(error => { if (!controller.signal.aborted) throw error; });
	const [result] = await Promise.all([browserResult.finally(() => controller.abort()), driving]);
	assert.equal(result, "PASS", result);
});
