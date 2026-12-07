// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Requires Chromium: CHROMIUM_BIN=/path/to/chromium TEST_FILTER=transcript-find.browser npm run test:unit
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type * as Esbuild from "esbuild";
import type { CONTEXT_MARKER } from "../../src/shared/mentions";
import type { VscodeButton, VscodeTextfield } from "../../src/webview/controls";
import type { prepareEvidenceSearch, renderMarkdownInto, updateEvidence } from "../../src/webview/components/transcript/content-blocks";
import type { FindBar, messageSearchText } from "../../src/webview/components/transcript/find";
import type { createTranscript } from "../../src/webview/components/transcript/transcript";
import type { createTranscriptViewport } from "../../src/webview/components/transcript/transcript-viewport";
import { readBrowserResult } from "../browser-result";

function assertThat(condition: unknown, message: string): void {
	if (!condition) throw new Error(message);
}

async function untilText(element: HTMLElement, text: string, visible = false, details?: () => string): Promise<void> {
	const ready = () => element.textContent === text && (!visible || element.checkVisibility());
	if (ready()) return;
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const timer = setTimeout(() => {
		const field = element.closest("[role=search]")?.querySelector<VscodeTextfield>(".find-input");
		const query = field?.value ?? "";
		const shownQuery = query.length > 100 ? `${JSON.stringify(query.slice(0, 100))} (${query.length} characters)` : JSON.stringify(query);
		reject(new Error(`Waiting for ${JSON.stringify(text)} (${element.className}); found ${JSON.stringify(element.textContent)}, visible=${element.checkVisibility()}, query=${shownQuery}${details ? `; ${details()}` : ""}`));
	}, 3000);
	const observer = new MutationObserver(() => { if (ready()) resolve(); });
	observer.observe(element, { subtree: true, childList: true, characterData: true, attributes: visible });
	try { await promise; }
	finally { clearTimeout(timer); observer.disconnect(); }
}

async function enterFindQuery(field: VscodeTextfield, query: string): Promise<void> {
	await field.updateComplete;
	const input = field.wrappedElement;
	input.value = query;
	input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
}

async function verifyMountedFind(createViewport: typeof createTranscriptViewport, create: typeof createTranscript): Promise<void> {
	const viewport = createViewport("", undefined, () => {});
	const scroller = viewport.el;
	const transcript = create({
		viewport, changesByTool: new Map(), diffsByTool: new Map(), inlineDiffSources: new Map(), requestDiff: () => {},
		session: { meta: null, state: null, connected: false, lifecycle: "stopped", hasPendingInput: false, home: "", agentBusy: false, settingDefaults: {} },
		rememberPrompt: () => {}, renderFooter: () => {}, focusComposer: () => {},
		shortPath: file => file, absPath: file => file, replayToolFrame: () => {},
	});
	const find = transcript.findBar;
	viewport.mount();
	document.body.append(viewport.followButton, find.el, scroller);
	viewport.bindScrolling(() => {}, () => {}, () => {});
	let scans = 0;
	let pageRequests = 0;
	transcript.setPageNavigation(async () => { pageRequests++; return "unavailable"; }, false, async function* () {
		scans++;
		yield { key: "other-page", text: "Unrelated history" };
	}, async () => { pageRequests++; });
	for (let i = 0; i < 40; i++) {
		if (i === 16) transcript.addMessage({ role: "user", content: "Open **the R&amp;D** report." }, "offscreen-prompt");
		else transcript.appendNotice(i === 31 ? "the R&D report (selected entry)" : `Neighbor ${i}`);
	}
	const paint = async () => {
		for (let i = 0; i < 3; i++) {
			const { promise, resolve } = Promise.withResolvers<void>();
			requestAnimationFrame(() => resolve());
			await promise;
		}
	};
	const scroll = async (position: number) => {
		const { promise, resolve } = Promise.withResolvers<void>();
		scroller.addEventListener("scroll", () => resolve(), { once: true });
		scroller.scrollTop = position;
		await promise;
		await paint();
	};
	await paint();
	viewport.followButton.click();
	await scroll(31 * 48);
	const target = () => scroller.querySelector<HTMLElement>('[data-row-key="root:offscreen-prompt"]');
	const current = () => scroller.querySelector("mark.current");
	assertThat(!target(), "The retained prompt must start outside the mounted viewport window");
	const field = find.el.querySelector<VscodeTextfield>(".find-input")!;
	const status = find.el.querySelector<HTMLElement>(".find-status")!;
	find.open();
	await enterFindQuery(field, "the R&D report");
	await untilText(status, "2/2");
	const selectedRow = current()?.closest("[data-row-key]");
	assertThat(!target() && selectedRow?.textContent?.includes("(selected entry)"), "Find did not count the unmounted Markdown prompt without revealing it");
	const selectedText = window.getSelection()?.toString();
	const scanCount = scans;
	const top = 16 * 48;
	await scroll(top);
	assertThat(scroller.scrollTop === top && scans === scanCount && pageRequests === 0, "Decorating a newly mounted row moved the viewport or searched or fetched history again");
	assertThat(window.getSelection()?.toString() === selectedText, "Decorating a newly mounted row changed the browser text selection");
	const row = target();
	const markedText = Array.from(row?.querySelectorAll("mark.find-hit") ?? [], mark => mark.textContent).join("");
	assertThat(markedText === "the R&D report" && row?.querySelector("strong")?.textContent === "the R&D", "Scrolling did not highlight the complete newly mounted phrase while preserving bold text");
	assertThat(status.textContent === "2/2" && current()?.closest("[data-row-key]") === selectedRow && !row?.querySelector("mark.current"), "Decorating a newly mounted row moved the selected Find match");
	find.close();
}

async function verifyFind(
	Find: typeof FindBar, prepare: typeof prepareEvidenceSearch, update: typeof updateEvidence, render: typeof renderMarkdownInto,
	project: typeof messageSearchText, contextMarker: typeof CONTEXT_MARKER,
	createViewport: typeof createTranscriptViewport, create: typeof createTranscript,
): Promise<void> {
	const result = document.getElementById("result")!;
	try {
		const root = document.getElementById("transcript")!;
		const page = Promise.withResolvers<void>();
		const reveal = Promise.withResolvers<void>();
		const revealStarted = Promise.withResolvers<string>();
		const pendingSource = Promise.withResolvers<void>();
		const pendingFinished = Promise.withResolvers<void>();
		let earlierKind: "page" | "target" | undefined = "page";
		let remoteDirection: string | undefined;
		let laterAttempts = 0;
		const sourceQueries: string[] = [];
		const revealKeys: string[] = [];
		let searchAttempts = 0;
		let controlsSignal: AbortSignal | undefined;
		let pendingSignal: AbortSignal | undefined;
		let staleProjected = false;
		let projected = false;
		let loadedPages = 0;
		const current = document.createElement("details");
		current.dataset.rowKey = "current";
		const evidence = document.createElement("pre");
		const raw = document.createElement("details");
		raw.className = "tool-structured";
		const rawBody = document.createElement("pre");
		raw.append(document.createElement("summary"), rawBody);
		current.append(document.createElement("summary"), evidence, raw);
		update(current, "needle");
		update(raw, "needle raw evidence");
		root.append(current);
		const addRow = (key: string, text: string): HTMLElement => {
			const row = document.createElement("div");
			row.dataset.rowKey = key;
			row.textContent = text;
			root.prepend(row);
			return row;
		};
		const find = new Find(root, {
			async *source(signal, query) {
				sourceQueries.push(query);
				if (query === "needle") {
					controlsSignal = signal;
					yield { key: "current", text: () => { throw new Error("Mounted rows must use their rendered text"); } };
					yield { key: "retained", text: () => { projected = true; return "NEEDLE needle"; } };
					await page.promise;
					yield { key: "remote", text: "needle", unloaded: earlierKind ? { direction: "earlier", kind: earlierKind } : undefined };
					return;
				}
				if (query === "future-match") {
					controlsSignal = signal;
					yield { key: "later", text: query, unloaded: { direction: "later", kind: "target" } };
					return;
				}
				if (query === "retry-search") {
					if (++searchAttempts === 1) throw new Error("Unavailable history");
					yield { key: "search-retry", text: query };
					return;
				}
				if (query === "stale") {
					pendingSignal = signal;
					try {
						await pendingSource.promise;
						yield { key: "stale", text: () => { staleProjected = true; return "stale"; } };
					} finally { pendingFinished.resolve(); }
				}
			},
			async reveal(key, _signal, direction) {
				revealKeys.push(key);
				if (key === "search-retry") return addRow(key, "retry-search");
				if (key === "later") {
					assertThat(direction === "later", "Later Find reveal did not carry its direction");
					if (++laterAttempts === 1) return;
					return addRow(key, "future-match");
				}
				revealStarted.resolve(key);
				await reveal.promise;
				if (key === "remote") { earlierKind = undefined; remoteDirection = direction; }
				return addRow(key, key === "remote" ? "needle" : "NEEDLE needle");
			},
			showEarlier: () => {
				if (++loadedPages === 1) return false;
				earlierKind = "target";
				return true;
			},
			prepareSearch: (query, row, filter) => prepare(row, query, filter),
			onClose: opener => opener?.focus({ preventScroll: true }),
			onNavigate: () => {},
		});
		const opener = document.createElement("button");
		opener.textContent = "Return to conversation";
		document.body.append(opener, find.el);
		const field = find.el.querySelector<VscodeTextfield>(".find-input")!;
		const status = find.el.querySelector<HTMLElement>(".find-status")!;
		const earlier = find.el.querySelector<HTMLElement>(".mini")!;
		const currentHit = () => root.querySelector("mark.current");
		const press = (target: HTMLElement, key: string, shiftKey = false) => {
			const event = new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true });
			target.dispatchEvent(event);
			return event;
		};
		field.value = "needle";
		find.open();
		assertThat(currentHit()?.parentElement === evidence && current.open, "Mounted opted-in evidence was not immediately highlighted and expanded");
		assertThat(!rawBody.textContent, "Find materialized raw evidence to look for a match");
		rawBody.textContent = "needle raw evidence";
		assertThat(!root.querySelector("[data-row-key=retained]"), "Searching mounted an offscreen row before selection");
		page.resolve();
		await untilText(status, "3/3");
		assertThat(projected && earlier.textContent === "Show earlier page", "Did not scan lazy text and the remote page");
		assertThat(earlier.checkVisibility() && earlier.title === "Render earlier messages so their matches can be shown", "Earlier-page action did not expose its direction");
		field.dispatchEvent(new KeyboardEvent("keydown", { key: "F3", shiftKey: true, bubbles: true }));
		assertThat(await revealStarted.promise === "retained" && !root.querySelector("[data-row-key=retained]"), "Expected async reveal before highlighting the retained key");
		reveal.resolve();
		await untilText(status, "2/3");
		assertThat(!rawBody.querySelector("mark.find-hit"), "Find highlighted raw evidence after it was rendered");
		assertThat(currentHit()?.textContent === "needle" && currentHit()?.closest("[data-row-key=retained]"), "Previous match did not select the second hit in transcript order");
		field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }));
		await untilText(status, "1/3");
		assertThat(currentHit()?.textContent === "NEEDLE", "Shift+Enter did not navigate smart-case matches");
		earlier.click();
		await untilText(status, "Unable to show earlier messages. Try again.");
		assertThat(!earlier.hasAttribute("disabled") && earlier.checkVisibility() && status.getAttribute("aria-live") === "polite", "Unavailable earlier page did not announce a retryable failure");
		assertThat(status.checkVisibility() && earlier.textContent === "Show earlier page" && !root.querySelector("[data-row-key=remote]"), "Unavailable earlier-page action lost the retry or unexpectedly revealed its target");
		earlier.click();
		await untilText(earlier, "Show earlier matches");
		assertThat(loadedPages === 2 && !root.querySelector("[data-row-key=remote]"), "Earlier-page retry must load one page without revealing a farther match");
		earlier.click();
		await untilText(status, "1/4");
		assertThat(remoteDirection === "earlier" && currentHit()?.closest("[data-row-key=remote]"), "Explicit earlier-match action did not select the newly loaded row");
		field.value = "stale";
		find.refresh();
		field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		assertThat(!find.isOpen && pendingSignal?.aborted, "Escape did not close Find and cancel in-flight iteration");
		pendingSource.resolve();
		await pendingFinished.promise;
		assertThat(!staleProjected && !root.querySelector("mark.find-hit"), "Cancelled search projected a late hit or left highlights");

		find.open(opener);
		await enterFindQuery(field, "future-match");
		await untilText(status, "Matches in later messages");
		const later = find.el.querySelector<HTMLElement>("[title='Render later messages so their matches can be shown']")!;
		assertThat(later.textContent?.trim() === "Show later matches" &&
			(later.getAttribute("aria-label") ?? later.textContent?.trim()) === "Show later matches" && later.checkVisibility(), "Later result did not expose its direction in the action's accessible name and tooltip");
		later.click();
		await untilText(status, "Unable to show later messages. Try again.");
		assertThat(!later.hasAttribute("disabled") && later.checkVisibility() && !currentHit(), "Unavailable later reveal did not leave a visible retry without selecting a match");
		later.click();
		await untilText(status, "1/1");
		assertThat(laterAttempts === 2 && currentHit()?.closest("[data-row-key=later]"), "Retry did not select the intended later match");
		const sourceStart = sourceQueries.length;
		const revealStart = revealKeys.length;
		const retryRow = '[data-row-key="search-retry"]';
		const retrySearch = find.el.querySelector<VscodeButton>("vscode-button.mini")!;
		let retryClicks = 0;
		let retrySearchStarted = false;
		const retryDetails = () => JSON.stringify({
			field: field.value, native: field.wrappedElement.value, attempts: searchAttempts,
			queries: sourceQueries.slice(sourceStart), revealKeys: revealKeys.slice(revealStart), mounted: !!root.querySelector(retryRow),
			clicks: retryClicks, searching: retrySearchStarted, enabled: !retrySearch.disabled, hidden: !retrySearch.checkVisibility(), focus: document.activeElement?.localName,
			selection: [field.wrappedElement.selectionStart, field.wrappedElement.selectionEnd],
		});
		await enterFindQuery(field, "retry-search");
		await untilText(status, "Unable to search conversation. Try again.", false, retryDetails);
		assertThat(searchAttempts === 1 && sourceQueries.slice(sourceStart).join(",") === "retry-search" && revealKeys.length === revealStart &&
			retrySearch.checkVisibility() && !retrySearch.disabled && !root.querySelector(retryRow) &&
			(retrySearch.getAttribute("aria-label") ?? retrySearch.textContent?.trim()) === "Retry search" && !currentHit(),
			`Source failure did not leave an accessible retry with the match still unmounted: ${retryDetails()}`);
		retrySearch.addEventListener("click", () => { retryClicks++; }, { once: true, capture: true });
		retrySearch.focus({ preventScroll: true });
		assertThat(document.activeElement === retrySearch && field.value === "retry-search" && field.wrappedElement.value === "retry-search",
			`Focusing retry did not retain the current query: ${retryDetails()}`);
		const retryProgress = new MutationObserver(() => { if (status.textContent === "Searching conversation…") retrySearchStarted = true; });
		retryProgress.observe(status, { childList: true, characterData: true });
		try {
			retrySearch.click();
			await untilText(status, "1/1", false, retryDetails);
		} finally { retryProgress.disconnect(); }
		assertThat(retryClicks === 1 && searchAttempts === 2 &&
			sourceQueries.slice(sourceStart).join(",") === "retry-search,retry-search" &&
			revealKeys.slice(revealStart).join(",") === "search-retry" && currentHit()?.closest(retryRow),
			`Retry search did not rescan once, reveal, and highlight the intended unmounted hit: ${retryDetails()}`);
		find.close();
		root.querySelector('[data-row-key="remote"]')?.remove();
		for (const label of ["Previous match", "Next match", "Show earlier page"]) {
			earlierKind = "page";
			find.open(opener);
			await enterFindQuery(field, "needle");
			await untilText(earlier, "Show earlier page", true);
			assertThat(earlier.checkVisibility() && currentHit(), `History action and active highlight must be visible before Escape from ${label}`);
			const control = label === "Show earlier page" ? earlier : Array.from(find.el.querySelectorAll<HTMLElement>("button, vscode-button")).find(button => button.getAttribute("aria-label") === label)!;
			control.focus();
			assertThat(document.activeElement === control, `Could not focus ${label}`);
			const escaped = press(control, "Escape");
			assertThat(escaped.defaultPrevented && !find.el.checkVisibility() && controlsSignal?.aborted, `Escape from ${label} did not dismiss and cancel Find`);
			assertThat(document.activeElement === opener && !root.querySelector("mark.find-hit"), `Escape from ${label} did not restore focus and clear highlights`);
		}

		root.replaceChildren();
		const unicode = addRow("unicode", "İstanbul");
		find.open(opener);
		await enterFindQuery(field, "stanbul");
		await untilText(status, "1/1");
		assertThat(currentHit()?.textContent === "stanbul" && unicode.textContent === "İstanbul", "Unicode case-folding moved the highlight outside its original offsets");
		find.close();
		assertThat(unicode.textContent === "İstanbul" && !unicode.querySelector("mark"), "Clearing Find did not preserve the original Unicode message");

		const markdown = addRow("markdown", "");
		render(markdown, "Open **the settings** now.");
		const paragraphs = addRow("paragraphs", "");
		for (const text of ["Ends at a boundary ", "continues here."]) {
			const paragraph = document.createElement("p");
			paragraph.textContent = text;
			paragraphs.append(paragraph);
		}
		find.open(opener);
		await enterFindQuery(field, "the settings now");
		await untilText(status, "1/1");
		assertThat(Array.from(markdown.querySelectorAll("mark.current"), mark => mark.textContent).join("") === "the settings now" &&
			markdown.querySelector("strong mark.current")?.textContent === "the settings", "Find did not highlight an entire phrase across inline formatting while preserving bold");
		// Dispatch input through the real debounced Find path; the status change is the completion signal.
		await enterFindQuery(field, "boundary continues");
		await untilText(status, "No matches");
		assertThat(!paragraphs.querySelector("mark.find-hit"), "Find highlighted a phrase spanning two separate paragraphs");
		find.close();

		const inlineRun = addRow("long-inline", "");
		const longPhrase = "a".repeat(5001);
		const inlineNodes = document.createDocumentFragment();
		for (const character of longPhrase) {
			const span = document.createElement("span");
			span.textContent = character;
			inlineNodes.append(span);
		}
		inlineRun.append(inlineNodes);
		find.open(opener);
		await enterFindQuery(field, longPhrase);
		await untilText(status, "1/1");
		// Keep the CSS Custom Highlight access at one named browser-API boundary.
		const highlightHost = CSS as typeof CSS & { highlights: { get(name: string): Iterable<Range> | undefined; has(name: string): boolean } };
		const highlights = highlightHost.highlights;
		const currentRange = Array.from(highlights.get("pilot-find-current") ?? [])[0];
		assertThat(currentRange?.toString() === longPhrase && inlineRun.querySelectorAll("mark.find-hit").length <= 5000 &&
			inlineRun.querySelectorAll("span").length === 5001,
			"Find did not cover the complete selected phrase across 5,001 inline nodes within its bounded wrapper budget");
		find.close();
		assertThat(inlineRun.textContent === longPhrase && !highlights.has("pilot-find-current"), "Clearing Find changed the selected phrase or left its CSS highlight active");

		const cap = document.createElement("pre");
		cap.dataset.rowKey = "long-output";
		cap.textContent = Array.from({ length: 5001 }, (_, index) => `${index + 1}: zebra`).join("\n");
		root.replaceChildren(cap);
		root.scrollTop = 0;
		find.open(opener);
		await enterFindQuery(field, "zebra");
		const selectedLine = async (line: 1 | 5001) => {
			await untilText(status, `${line}/5001`);
			const selected = cap.querySelector("mark.current")!;
			assertThat(selected?.textContent === "zebra" && cap.querySelectorAll("mark.current").length === 1, `No unique active highlight for hit ${line}`);
			const prefix = document.createRange();
			prefix.setStart(cap, 0);
			prefix.setEndBefore(selected);
			assertThat(prefix.toString().endsWith(line === 1 ? "1: " : "\n5001: "), `Active highlight did not cover line ${line}`);
			const hit = selected.getBoundingClientRect();
			const clip = root.getBoundingClientRect();
			assertThat(hit.top >= clip.top && hit.bottom <= clip.bottom && hit.height > 0, `Hit ${line} was not scrolled into the visible transcript`);
			assertThat(cap.querySelectorAll("mark.find-hit").length <= 5000, "Find exceeded the markup budget when wrapping to an otherwise unmarked hit");
		};
		await selectedLine(1);
		press(field, "Enter", true);
		await selectedLine(5001);
		press(field, "F3");
		await selectedLine(1);
		find.close();
		root.remove();
		find.el.remove();
		opener.remove();

		assertThat(project({
			role: "assistant",
			stopReason: "error",
			errorMessage: "Visible failure",
			details: { raw: "message transport" },
			content: [
				{ type: "text", text: "**Visible answer**", extra: "raw text metadata" },
				{ type: "thinking", thinking: "**Visible summary**", summary: true, signature: "raw signature" },
				{ type: "toolCall", arguments: { command: "raw tool argument" } },
				{ type: "redactedThinking", thinking: "hidden thought" },
				{ type: "fallback", text: "hidden fallback" },
				{ type: "anthropicServerTool", block: { output: "raw provider output" } },
				{ type: "future", payload: "raw unknown evidence" },
			],
		}) === ["Visible answer", "Visible summary", "Visible failure"].join("\n"), "Offscreen assistant search did not project only visible prose, thinking summaries, and errors");
		assertThat(project({ role: "assistant", content: "Partial answer", stopReason: "error", errorMessage: "Rate limit exceeded", pilotRetryStatus: "Retrying (1/10) in 30s" }) ===
			"Partial answer\nRetrying (1/10) in 30s: Rate limit exceeded", "Offscreen search did not retain one retry reason alongside the retry timing");
		const prompt = ["Typed [R&amp;D prompt](https://example.test/hidden-destination)", "", "---", contextMarker, "", "Hidden editor context"].join("\n");
		assertThat(project({ role: "user", content: prompt }) === "Typed R&D prompt", "Offscreen prompt search included hidden context or link destinations, or missed the decoded label");
		const headline = "Inspecting <retry> wrappers before requesting another attempt from the provider.";
		const remainder = "Read the backoff policy again.";
		const rawThought = "Ordinary unmarked thinking.";
		const searchText = project({ role: "assistant", content: [
			{ type: "thinking", thinking: ["", ` **${headline}** `, "\t", remainder, ""].join("\n"), summary: true, duration: 25, providerNote: { trace: "raw metadata" }, signature: "opaque signature" },
			{ type: "thinking", thinking: rawThought },
		] });
		assertThat(searchText === [headline, remainder, rawThought].join("\n"), "Offscreen Find did not preserve the provider summary's headline, remainder, and raw thought projection");
		assertThat(project({ role: "user", content: ["Typed prompt", "", "---", contextMarker, "", "Hidden editor context"].join("\n") }) === "Typed prompt", "Offscreen user prompt search included hidden context");
		assertThat(project({ role: "user", display: false, content: "hidden content" }) === "" &&
			project({ role: "custom", customType: "async-result", content: "hidden content" }) === "" &&
			project({ role: "toolResult", content: "hidden content" }) === "" &&
			project({ role: "sideQuestion", content: "hidden content" }) === "", "Find projected content without its own visible transcript row");
		await verifyMountedFind(createViewport, create);
		result.textContent = "PASS";
	} catch (error) {
		result.textContent = error instanceof Error ? error.message : String(error);
	}
}

test("Find navigates retained, mounted, and paged hits and dismisses from its controls", async t => {
	const chromium = process.env.CHROMIUM_BIN ?? (process.env.PATH ?? "").split(path.delimiter)
		.flatMap(dir => ["chromium", "chromium-browser", "google-chrome", "chrome.exe"].map(name => path.join(dir, name)))
		.find(file => fs.existsSync(file));
	assert.ok(chromium, "Chromium is required; set CHROMIUM_BIN to its executable");
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-transcript-find-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const { build } = createRequire(import.meta.url)("esbuild") as typeof Esbuild;
	await build({
		stdin: {
			contents: [
				'import "./src/webview/controls";',
				'import { CONTEXT_MARKER } from "./src/shared/mentions";',
				'import { FindBar, messageSearchText } from "./src/webview/components/transcript/find";',
				'import { prepareEvidenceSearch, renderMarkdownInto, updateEvidence } from "./src/webview/components/transcript/content-blocks";',
				'import { createTranscript } from "./src/webview/components/transcript/transcript";',
				'import { createTranscriptViewport } from "./src/webview/components/transcript/transcript-viewport";',
				assertThat.toString(),
				untilText.toString(),
				enterFindQuery.toString(),
				verifyMountedFind.toString(),
				`void (${verifyFind.toString()})(FindBar, prepareEvidenceSearch, updateEvidence, renderMarkdownInto, messageSearchText, CONTEXT_MARKER, createTranscriptViewport, createTranscript);`,
			].join("\n"),
			resolveDir: process.cwd(),
		},
		outfile: path.join(dir, "find.js"), bundle: true, platform: "browser", target: "es2022", format: "iife", logLevel: "silent",
	});
	const file = path.join(dir, "index.html");
	fs.writeFileSync(file, [
		"<!doctype html>",
		"<style>",
		".hidden, .sr-only { display: none; }",
		"#transcript, .transcript { height: 192px; max-width: 500px; overflow: auto; overflow-anchor: none; }",
		"#transcript pre { margin: 0; }",
		".transcript > [data-row-key] { box-sizing: border-box; display: flow-root; height: 48px; margin: 0; }",
		"</style>",
		'<div id="transcript"></div><pre id="result">PENDING</pre>',
		'<script>window.acquireVsCodeApi = () => ({}); window.addEventListener("error", e => { document.getElementById("result").textContent = e.message; }); window.addEventListener("unhandledrejection", e => { document.getElementById("result").textContent = String(e.reason); });</script>',
		'<script src="find.js"></script>',
		"",
	].join("\n"));
	const result = await readBrowserResult(chromium, pathToFileURL(file).href, path.join(dir, "profile"), "#result", { timeout: 20_000 });
	assert.equal(result, "PASS", result);
});
