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
import { readBrowserResult } from "../browser-result";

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
		function event(ev: Record<string, unknown>): void {
			window.dispatchEvent(new MessageEvent("message", { data: { type: "event", ev } }));
			flush();
		}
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

		const summaryBlock = { type: "thinking", thinking: "**Fixing retry wrappers**", summary: true, duration: 1 };
		event(assistantFrame("SecondWorker", "message_start", [summaryBlock], "duration-summary"));
		const compactRow = element('.sa-entry[data-agent-id="SecondWorker"][data-entry-id="message:assistant:duration-summary"]');
		const compactHeading = compactRow.querySelector<HTMLElement>(".task-thinking-heading");
		check(compactHeading, "Missing compact task summary heading");
		const compactTitle = compactHeading.querySelector(".task-thinking-title");
		check(compactTitle?.checkVisibility() && compactTitle.textContent === "Fixing retry wrappers", "Provider summary must show its cleaned headline on arrival");
		check(compactHeading.querySelector('[data-icon="thought"]')?.checkVisibility(), "The compact headline must retain the visible thought glyph");
		check(!compactHeading.innerText.includes("Thinking") && compactHeading.innerText.includes("Task: SecondWorker") && compactRow.innerText.split("Task: SecondWorker").length === 2, "Thinking-only summary must show its task once and omit the generic label");
		const controls = [...compactRow.querySelectorAll<HTMLElement>("summary, button, vscode-button, [role=button]")].filter(control => control.checkVisibility());
		check(controls.length === 1 && !compactRow.innerText.includes("Duration"), "Duration-only summary must show one disclosure and no collapsed evidence or copy control");
		const compactControl = controls[0]!;
		const disclosure = compactControl.closest("details");
		check(disclosure, "Summary has no working disclosure");
		const opened = Promise.withResolvers<void>();
		disclosure.addEventListener("toggle", () => opened.resolve(), { once: true });
		compactControl.click();
		await opened.promise;
		flush();
		const facts = compactRow.querySelector<HTMLElement>(".task-thinking-metadata");
		check(facts?.checkVisibility() && /^Duration:?\s*1$/.test(facts.innerText.trim()), "The expanded summary must show the exact duration without invented units");
		check(!compactRow.querySelector("pre") && !compactRow.innerText.includes("Additional block evidence") && compactRow.innerText.split("Fixing retry wrappers").length === 2, "Duration must not create raw block JSON or repeat the headline");

		event({ type: "message_end", messageId: "root-provider-summary", message: { role: "assistant", content: [summaryBlock] } });
		const rootSummary = element(".transcript > .msg.assistant:not(.sa-entry) .thinking-summary-heading");
		const rootSummaryLine = rootSummary.parentElement?.querySelector(".thinking-summary-line");
		check(rootSummary.innerText === "Thinking summary" && rootSummaryLine?.textContent === "Fixing retry wrappers...", "The same provider summary must keep the existing retained root layout and label");

		const plainSummary = { type: "thinking", thinking: "**No extra details.**", summary: true, signature: "ignored-opaque-signature" };
		event(assistantFrame("SecondWorker", "message_start", [plainSummary], "plain-summary"));
		const plainRow = element('.sa-entry[data-agent-id="SecondWorker"][data-entry-id="message:assistant:plain-summary"]');
		check(plainRow.querySelector<HTMLElement>(".task-thinking-title")?.innerText === "No extra details.", "A plain summary keeps its literal punctuation");
		check(!plainRow.querySelector("details, summary, button, vscode-button, [role=button]") && !plainRow.textContent?.includes("ignored-opaque-signature"), "Opaque-only metadata must not create a disclosure");
		for (const duration of [-1, "1"]) {
			event(assistantFrame("SecondWorker", "message_update", [{ ...plainSummary, duration }], "plain-summary"));
			const detail = plainRow.querySelector<HTMLDetailsElement>("details");
			check(detail && !plainRow.querySelector(".task-thinking-duration"), "Unexpected duration values are provider data, not elapsed time");
			if (!detail.open) {
				const toggled = Promise.withResolvers<void>();
				detail.addEventListener("toggle", () => toggled.resolve(), { once: true });
				detail.open = true;
				await toggled.promise;
			}
			check(JSON.parse(detail.querySelector("pre")!.textContent!).duration === duration, "Preserve the supplied provider value and its type");
		}
		event(assistantFrame("SecondWorker", "message_update", [{ ...plainSummary, providerNote: "Provider note without extra summary lines" }], "plain-summary"));
		check(plainRow.querySelector("summary")?.checkVisibility(), "Readable provider evidence alone must make the task summary expandable");
		event(assistantFrame("SecondWorker", "message_end", [plainSummary, { type: "text", text: "Final reply" }], "plain-summary"));
		check(plainRow.querySelector<HTMLElement>(".task-thinking-title")?.innerText === "No extra details." && !plainRow.querySelector<HTMLElement>(".task-thinking-heading")?.innerText.includes("Task: SecondWorker") && plainRow.innerText.includes("Final reply") && plainRow.innerText.split("Task: SecondWorker").length === 2, "A mixed summary and reply must keep the headline and move the single task label out of it");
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
		const rebased = {
			...firstAttach,
			messages: [recovered, { ...liveRoot, pilotPlacement: { ...liveRoot.pilotPlacement, transcriptIndex: 1 } }],
			subagents: [childFrame(2)],
			runtimeEvents: [{ type: "tool_execution_end", toolCallId: "missed-detached", toolName: "bash", args: { command: "detached" }, pilotPlacement: { transcriptIndex: 2, receipt: 12 }, result: { content: [{ type: "text", text: "Detached tool result" }] } }],
		};
		for (const conversationId of [rebased.conversationId, "cold-rebase-replay"]) {
			window.dispatchEvent(new MessageEvent("message", { data: { ...rebased, conversationId } }));
			flush();
			const prefix = [...transcript.children].find(row => row.textContent?.includes(recovered.content));
			const assistant = [...transcript.children].find(row => row.textContent?.includes(liveRoot.content));
			const cards = document.querySelectorAll('[data-tool-call-id="missed-detached"]');
			const child = byId("PrependWorker", liveChild.id);
			check(prefix && assistant && cards.length === 1 && cards[0].textContent?.includes("Detached tool result"), "Rebased attach must restore the prefix, root assistant and single detached result");
			check(before(prefix, assistant) && before(assistant, cards[0]) && before(cards[0], child), "Rebased prefix, detached tool and child must appear in receipt order on refresh and cold attach");
			if (conversationId === rebased.conversationId) check(child === mountedChild, "Same-conversation prepend must retain the mounted child row");
		}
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
		const errors = Reflect.get(window, "testErrors") as string[];
		check(errors.length === 0, `Production renderer raised errors: ${errors.join("; ")}`);
		result.textContent = "PASS";
	} catch (error) {
		result.textContent = `FAIL: ${error instanceof Error ? error.stack : String(error)}`;
	}
}

test("production subagent DOM preserves retained tool output and scroll while rendering changed entries", async t => {
	const executable = chromium();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-stream-dom-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const { build } = createRequire(import.meta.url)("esbuild") as typeof Esbuild;
	await build({ entryPoints: [path.resolve("src/webview/main.ts")], outfile: path.join(dir, "webview.js"), bundle: true, platform: "browser", target: "es2022", format: "iife", logLevel: "silent" });
	fs.copyFileSync(path.resolve("src/webview/style.css"), path.join(dir, "webview.css"));
	const html = [
		"<!doctype html>",
		'<meta charset="utf-8">',
		'<link rel="stylesheet" href="webview.css">',
		"<style>:root { --vscode-font-family: sans-serif; --vscode-font-size: 13px; --vscode-foreground: #ddd; --vscode-editor-background: #181818; --vscode-panel-border: #555; --vscode-editorWidget-background: #222; --vscode-charts-orange: #d18616; } .out, .sa-body pre.out { height: 60px; width: 180px; overflow: auto; white-space: pre; } .hidden { display: none; }</style>",
		'<div id="app"></div><pre id="test-result">PENDING</pre>',
		"<script>",
		"window.testErrors = []; window.addEventListener('error', event => window.testErrors.push(event.message));",
		"window.acquireVsCodeApi = () => ({ postMessage() {}, getState() {}, setState() {} });",
		"window.testFrames = new Map(); let frameId = 0;",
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
	const result = await readBrowserResult(executable, pathToFileURL(file).href, path.join(dir, "profile"), "#test-result", { args: ["--window-size=1280,1024"] });
	assert.equal(result, "PASS", result);
});
