// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type { ChatTranscriptPage } from "../../src/shared/protocol";
import type { VscodeButton, VscodeTextarea } from "../../src/webview/controls";
import { copyBrowserWebview, driveBrowser, readBrowserResult, type BrowserStep } from "../browser-result";

type CaseResult = { name: string; error?: string };

async function checkLastPrompt(): Promise<CaseResult[]> {
	type Data = Record<string, unknown>;
	const posted = Reflect.get(window, "testPosted") as Data[];
	const frames = Reflect.get(window, "testFrames") as Map<number, FrameRequestCallback>;
	const results: CaseResult[] = [];
	const generation = 51;
	const token = (index: number) => `prompt/1/${index}/0/${index + 1}`;
	const repeated = "Review the changes.";
	const user = (messageId: string, timestamp: number, content: unknown = repeated) => ({ role: "user", messageId, timestamp, content });
	const output = (messageId: string, content = messageId) => ({ role: "assistant", messageId, content: [{ type: "text", text: content }] });
	const laterOutput = (prefix: string, count = 18) => Array.from({ length: count }, (_, i) => output(`${prefix}-${i}`));
	const page = (offset: number, messages: unknown[], before: string | null, after: string | null, watermark = 9): ChatTranscriptPage => ({
		generation, watermark, anchor: token(offset), offset, rootCount: 201,
		before, after, messages, subagents: [], runtimeEvents: [], supportsOldest: true,
	});
	const anchorPage = page(10, [output("saved-reader"), ...laterOutput("anchor")], token(10), token(27));
	const beforeTail = token(101);
	const tail = page(101, Array.from({ length: 100 }, (_, i) => ({ role: "toolResult", toolCallId: `tail-tool-${i}`, toolName: "bash", content: [{ type: "text", text: `Evidence ${i}` }] })), beforeTail, null);
	const targetPage = {
		...page(39, [user("old-human", 200), user("paged-human", 100), { ...user("agent-user", 300), attribution: "agent" }], token(39), token(67)),
		messageIndices: [39, 57, 67],
	};

	function check(condition: unknown, detail: string): asserts condition {
		if (!condition) throw new Error(detail);
	}
	function el<T extends HTMLElement = HTMLElement>(selector: string): T {
		const node = document.querySelector<T>(selector);
		check(node, `Missing ${selector}`);
		return node;
	}
	function flush(): void {
		for (let i = 0; frames.size; i++) {
			check(i < 100, "Transcript rendering did not settle");
			const callbacks = [...frames.values()];
			frames.clear();
			for (const callback of callbacks) callback(performance.now());
		}
	}
	async function step(name: string, action: () => void | Promise<void>): Promise<void> {
		try { await action(); results.push({ name }); }
		catch (error) { results.push({ name, error: error instanceof Error ? error.stack : String(error) }); }
	}
	function send(data: Data): void {
		window.dispatchEvent(new MessageEvent("message", { data }));
		flush();
	}
	async function settle(): Promise<void> {
		await Promise.resolve();
		flush();
		await Promise.resolve();
		flush();
	}
	function snapshot(id: string, options: { status?: "stopped" | "starting" | "idle"; transcriptPage?: ChatTranscriptPage; transcriptExcerpt?: true; messages?: unknown[] } = {}): void {
		const { status = "idle", ...rest } = options;
		send({ type: "init", conversationId: id, meta: { id, status, cwd: "/workspace/project", title: "Synthetic chat", pid: 0, socket: "", createdAt: 0, updatedAt: 0, changedFiles: 0 },
			commands: [], pendingUi: [], queue: null, connected: status === "idle", home: "/home/test", messages: [], state: null,
			changes: [], diffGeneration: 0, inlineDiffSources: [], inflight: null, runningTools: [], presentation: { statuses: {}, widgets: {} }, subagents: [], runtimeEvents: [], ...rest });
	}
	function live(message: { messageId: string }, running = false): void {
		send({ type: "event", ev: { type: running ? "message_update" : "message_end", messageId: message.messageId, message } });
	}
	const button = el<HTMLButtonElement>(".jump-last-prompt");
	const reader = el(".transcript");
	const follow = el<HTMLButtonElement>(".follow-output");
	const latest = el<HTMLButtonElement>('[aria-label="Jump to latest"]');
	const composer = el<VscodeTextarea>(".composer vscode-textarea");
	const following = () => follow.getAttribute("aria-pressed") === "true";
	function visible(id: string): HTMLElement | undefined {
		const row = reader.querySelector<HTMLElement>(`[data-row-key="root:${id}"]`);
		if (!row || row.classList.contains("transcript-pinned")) return;
		const box = row.getBoundingClientRect();
		const viewport = reader.getBoundingClientRect();
		if (box.top >= viewport.top - 2 && box.top < viewport.bottom - 1 && box.bottom > viewport.top) return row;
	}
	function requestFrom(mark: number, before: string | null): Data {
		const requests = posted.slice(mark).filter(msg => msg.type === "requestTranscriptPage" && msg.before === before && !msg.direction);
		check(requests.length === 1, `Expected one page request for ${before}, got ${requests.length}`);
		return requests[0];
	}
	async function reply(request: Data, value: ChatTranscriptPage | null): Promise<void> {
		send({ type: "transcriptPage", generation: request.generation, requestId: request.requestId, page: value });
		await settle();
	}
	async function nativeKey(name: string): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		document.addEventListener("test-browser-step", () => resolve(), { once: true });
		document.documentElement.dataset.browserStep = name;
		await promise;
		await settle();
	}

	await step("held reader searches the real tail and lands once, then Latest and Follow still work", async () => {
		snapshot("paged-chat", { transcriptPage: anchorPage });
		check(visible("saved-reader") && !following(), "The saved anchor must be visible and paused before activation");
		check(posted.find(msg => msg.type === "ready")?.anchor === token(10), "The saved anchor was not requested on attach");
		button.focus({ preventScroll: true });
		const scrollBefore = reader.scrollTop;
		let mark = posted.length;
		button.click();
		const tailRequest = requestFrom(mark, null);
		mark = posted.length;
		await reply(tailRequest, tail);
		check(reader.scrollTop === scrollBefore && visible("saved-reader") && !following(), "Searching a full tool page must not move the reader");
		await reply(requestFrom(mark, beforeTail), targetPage);
		check(visible("paged-human") && !visible("old-human") && !following(), "The newest eligible root was not revealed directly");
		check(document.activeElement === button, "Paging moved focus away from the button");
		const targetTop = visible("paged-human")?.getBoundingClientRect().top;
		const scrollTopBeforeOutput = reader.scrollTop;
		live(output("streaming-output", "Streaming while the reader is paused"), true);
		const updatedTop = visible("paged-human")?.getBoundingClientRect().top;
		check(updatedTop === targetTop, `Live output dislodged the revealed prompt: top ${targetTop} → ${updatedTop}; scroll ${scrollTopBeforeOutput} → ${reader.scrollTop}`);
		mark = posted.length;
		button.click();
		check(visible("paged-human") && !posted.slice(mark).some(msg => msg.type === "requestTranscriptPage"), "Repeating the jump should reuse the resolved prompt");
		mark = posted.length;
		latest.click();
		await reply(requestFrom(mark, null), { ...tail, messages: [...tail.messages.slice(0, -1), output("retained-tail-output")] });
		check(visible("streaming-output") && !following(), "Jump to latest must reach the output without resuming Follow");
		follow.click();
		flush();
		check(following(), "Follow output must explicitly resume following");
		live(output("after-follow"));
		check(visible("after-follow"), "Follow did not track new output");
	});

	await step("title and path select the same newest human row; Enter and Space activate the one focused control", async () => {
		snapshot("unpaged-chat", { messages: [user("same-older", 50), user("same-latest", 50),
			{ ...user("agent", 200), attribution: "agent" }, { ...user("relay", 201), parentIrc: { from: "parent", body: "Relay" } },
			{ ...user("hidden", 300), display: false }, { role: "compactionSummary", messageId: "receipt", summary: "Summary" }, ...laterOutput("long")] });
		send({ type: "event", ev: { type: "queue_update", steering: [], followUp: ["Unsent queued follow-up"], liveSteered: 0 } });
		send({ type: "event", ev: { type: "subagent_lifecycle", payload: { id: "LastPromptWorker", status: "started" } } });
		send({ type: "event", ev: { type: "subagent_event", payload: { id: "LastPromptWorker", event: {
			type: "message_end", messageId: "child-prompt", message: user("child-prompt", 400, "Worker assignment"),
		} } } });
		send({ type: "insertText", text: "Unsent draft" });
		window.scrollTo(0, 3);
		const outer = window.scrollY;
		button.focus({ preventScroll: true });
		el(".header .title").click();
		check(visible("same-latest") && !following(), "Clicking the title must reveal the second matching human prompt");
		latest.click();
		el(".header .cwd").click();
		check(visible("same-latest") && document.activeElement === button, "Clicking the path must reveal the same prompt and preserve focus");
		check(composer.value === "Unsent draft" && window.scrollY === outer, "Navigation altered the draft or outer scroll");

		const dashboard = el('[title="Usage Dashboard"]');
		const board = el('[title="Open Sessions Board"]');
		await nativeKey("Tab");
		check(document.activeElement === dashboard, "The path must not add another Tab stop");
		await nativeKey("Shift+Tab");
		const outline = getComputedStyle(button);
		check(document.activeElement === button && button.matches(":focus-visible") && outline.outlineStyle !== "none" && parseFloat(outline.outlineWidth) >= 1,
			`Keyboard focus must remain visible on the single button: focused ${document.activeElement?.outerHTML.slice(0, 100)}, focus-visible ${button.matches(":focus-visible")}, outline ${outline.outline}`);
		let activations = 0;
		const countClick = () => activations++;
		button.addEventListener("click", countClick);
		for (const [index, key] of ["Enter", "Space"].entries()) {
			latest.click();
			await nativeKey(key);
			check(visible("same-latest") && document.activeElement === button && activations === index + 1, `${key} must reveal once and leave focus on the header button`);
		}
		button.removeEventListener("click", countClick);

		latest.click();
		const mark = posted.length;
		el(".header .dot").click();
		el(".header").click();
		dashboard.click();
		board.click();
		check(visible("long-17") && !visible("same-latest"), "Neither header background, status dot nor workbench shortcuts should jump");
		check(posted.slice(mark).filter(msg => msg.type === "command").map(msg => msg.name).join(",") === "openDashboard,openBoard", "Both neighboring shortcuts should still activate independently");

		live(user("attachment-only", 10, [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII=" }]));
		check(!visible("same-latest"), "New prompts must not automatically jump the paused reader");
		button.click();
		check(visible("attachment-only")?.querySelector("img"), "A newer attachment-only human prompt must be the target");
	});

	await step("retained unpaged history and stopped transcripts are readable without a connection", () => {
		snapshot("stopped-history", { status: "stopped", messages: [user("hidden-human", 10), ...laterOutput("early", 19),
			{ ...user("legacy-agent", 20), attribution: "agent" }, ...laterOutput("legacy-tail", 171)] });
		check(!reader.querySelector('[data-row-key="root:hidden-human"]') && !button.disabled, "The retained human prompt must not already be mounted");
		const mark = posted.length;
		button.click();
		check(visible("hidden-human") && !following(), "The stopped chat must reveal the retained target and pause Follow");
		check(!posted.slice(mark).some(msg => msg.type === "command" || msg.type === "requestTranscriptPage"), "Reading a locally retained transcript must not ask OMP to resume or fetch");
	});

	await step("stopped prompt identity does not collapse recorded entries with the same timestamp", () => {
		const recorded = (pilotTreeEntryId: string, content: string) => ({ role: "user", timestamp: 50, content, pilotTreeEntryId });
		snapshot("stopped-recorded", { status: "stopped", transcriptPage: page(0, [recorded("older", "Older recorded prompt"),
			recorded("newer", "Newer recorded prompt"), ...laterOutput("recorded-tail")], null, null) });
		button.click();
		const prompt = Array.from(reader.querySelectorAll<HTMLElement>(".msg.user")).find(row => row.textContent?.includes("Newer recorded prompt"));
		check(prompt && prompt.getBoundingClientRect().top < reader.getBoundingClientRect().bottom && !following(), "The jump must reveal the newer recorded prompt rather than its timestamp twin");
	});

	await step("stopping enriches the existing live prompt rather than inserting a duplicate", () => {
		const messages = [user("before-stop", 50, "Prompt before stopping"), ...laterOutput("stop-tail")];
		snapshot("stopping", { transcriptPage: page(0, messages, null, null) });
		button.click();
		const liveRow = visible("before-stop");
		check(liveRow, "The live prompt must be visible before stopping");
		snapshot("stopping", { status: "stopped", transcriptPage: page(0, [
			{ role: "user", timestamp: 50, content: "Prompt before stopping", pilotTreeEntryId: "recorded-before-stop" }, ...messages.slice(1),
		], null, null) });
		button.click();
		check(visible("before-stop") === liveRow && reader.querySelectorAll(".msg.user").length === 1 && !following(),
			"Recording the prompt must preserve its live row and not add a duplicate");
	});

	await step("stopping preserves both live rows when their text and timestamps are identical", () => {
		const prompts = [user("live-first", 50), user("live-second", 50)];
		const recorded = prompts.map(({ messageId, ...message }) => ({ ...message, pilotTreeEntryId: `disk-${messageId}` }));
		for (const offset of [0, 1]) {
			const id = `recorded-twins-${offset}`;
			snapshot(id, { transcriptPage: page(0, prompts, null, null) });
			const liveRows = [...reader.querySelectorAll<HTMLElement>(".msg.user")];
			check(liveRows.length === 2, "Both live prompts must be mounted");
			snapshot(id, { status: "stopped", transcriptPage: page(offset, recorded.slice(offset), offset ? token(offset) : null, null) });
			button.click();
			const stoppedRows = [...reader.querySelectorAll<HTMLElement>(".msg.user")];
			check(stoppedRows.length === 2 && stoppedRows[0] === liveRows[0] && stoppedRows[1] === liveRows[1] && visible("live-second") && !following(),
				`Recorded page at ${offset} must keep both original rows and reveal the second`);
		}
	});

	await step("resuming a stopped transcript keeps one editable row per saved prompt", () => {
		const id = "resume-recorded-prompts";
		const prompts = [user("before-edit", 60, "Previous prompt"), user("later-prompt", 60, "Later prompt")];
		const recorded = prompts.map(({ messageId, ...message }) => ({ ...message, pilotTreeEntryId: `disk-${messageId}` }));
		snapshot(id, { status: "stopped", transcriptPage: page(0, recorded, null, null) });
		const before = [...reader.querySelectorAll(".msg.user")];
		check(before.length === 2, "Stopped chat must show both saved prompts");
		const { messageId: _, ...previous } = prompts[0];
		snapshot(id, { transcriptPage: { ...page(0, [previous, prompts[1]], null, null), generation: generation + 1 } });
		const after = [...reader.querySelectorAll(".msg.user")];
		check(after.length === 2 && after[0] === before[0] && after[1] === before[1], "Resuming must reuse both saved rows, not add editable copies");
		const edit = after[0].querySelector<HTMLElement>('[aria-label^="Edit & resend from here"]');
		check(edit, "The previous prompt must be editable after resuming");
		const mark = posted.length;
		edit.click();
		const rewinds = posted.slice(mark).filter(msg => msg.type === "rewindTo");
		check(rewinds.length === 1 && rewinds[0].text === previous.content, "Editing the previous prompt must request one rewind to that prompt");
	});

	await step("loading, empty and stopped excerpts without a prompt do not move the reader", () => {
		snapshot("loading", { status: "starting" });
		check(button.disabled && following(), "Loading must disable the jump without pausing Follow");
		snapshot("empty");
		check(button.disabled && following(), "An empty conversation must disable the jump");
		snapshot("excerpt", { status: "stopped", transcriptExcerpt: true, transcriptPage: page(100, laterOutput("excerpt"), null, null) });
		const mark = posted.length;
		const scroll = reader.scrollTop;
		check(button.disabled && following(), "An excerpt without an available prompt must not advertise omitted history");
		button.click();
		check(reader.scrollTop === scroll && following() && posted.length === mark, "A disabled excerpt jump moved the reader or requested omitted history");
	});

	await step("unavailable, stale, repeating and exhausted page lookups preserve position and Follow", async () => {
		const initial = page(101, laterOutput("no-human"), beforeTail, null);
		const cases = [
			{ id: "unavailable", response: null, error: "Transcript history is unavailable" },
			{ id: "repeated", response: { ...targetPage, before: beforeTail }, error: "Transcript history is unavailable" },
			{ id: "stale", response: { ...targetPage, watermark: 8 }, error: "Transcript history is unavailable" },
			{ id: "exhausted", response: page(39, [output("older-output")], null, token(100)), error: "No user prompt in the available transcript" },
		];
		for (const { id, response, error } of cases) {
			snapshot(id, { transcriptPage: initial });
			check(!button.disabled && following(), `${id}: partial history must allow lookup before the user tries it`);
			const scroll = reader.scrollTop;
			const mark = posted.length;
			button.click();
			const request = requestFrom(mark, beforeTail);
			const afterRequest = posted.length;
			await reply(request, response);
			check(reader.scrollTop === scroll && following() && visible("no-human-17"), `${id}: a failed lookup changed the reader`);
			check(el("#app > .sr-only[role=status]").textContent?.includes(error), `${id}: the live-region outcome is missing or misleading`);
			check(button.disabled === (id === "exhausted") && !posted.slice(afterRequest).some(msg => msg.type === "requestTranscriptPage"), `${id}: search must stop; only exhausted history is known empty`);
		}
	});

	await step("new navigation, a new prompt, reset and session replacement discard late matches", async () => {
		const initial = page(101, laterOutput("race-tail"), beforeTail, null);
		for (const race of ["new-navigation", "new-prompt", "reset", "switch"]) {
			snapshot(race, { transcriptPage: initial });
			const mark = posted.length;
			button.click();
			const late = requestFrom(mark, beforeTail);
			if (race === "new-navigation") latest.click();
			else if (race === "new-prompt") live(user("new-root", 1, "New human input"));
			else if (race === "reset") send({ type: "reset", conversationId: race, state: null, messages: [output("reset-complete")], inflight: null,
				runningTools: [], changes: [], diffGeneration: 0, inlineDiffSources: [], presentation: { statuses: {}, widgets: {} }, subagents: [] });
			else snapshot("replacement", { messages: [user("replacement-prompt", 1), ...laterOutput("replacement-tail")] });
			flush();
			const scroll = reader.scrollTop;
			await reply(late, targetPage);
			check(reader.scrollTop === scroll && following() && !reader.querySelector('[data-row-key="root:paged-human"]'), `${race}: a stale reply affected the current transcript reader`);
			if (race === "new-prompt") {
				button.click();
				check(visible("new-root") && !following(), "The newer live human prompt must win over the old page result");
			}
		}
	});

	await step("keyboard navigation to a virtual row supersedes a pending prompt lookup", async () => {
		const agents = Array.from({ length: 100 }, (_, i) => ({ ...user(`agent-row-${i}`, i), attribution: "agent" }));
		snapshot("keyboard-navigation-race", { transcriptPage: page(101, agents, beforeTail, null) });
		const source = el<HTMLElement>('.transcript > .msg.user[data-row-key]');
		const destinationId = `agent-row-${Number(source.dataset.rowKey?.split("-").at(-1)) - 1}`;
		check(!reader.querySelector(`[data-row-key="root:${destinationId}"]`), "The keyboard destination must start outside the mounted range");
		const mark = posted.length;
		button.click();
		const late = requestFrom(mark, beforeTail);
		const copy = el<VscodeButton>(`[data-row-key="${source.dataset.rowKey}"] [title="Copy message"]`);
		await copy.updateComplete;
		copy.focus({ preventScroll: true });
		check(document.activeElement === copy, "The starting row's Copy control must have focus");
		await nativeKey("Shift+Tab");
		const focusedRow = document.activeElement?.closest<HTMLElement>("[data-row-key]")?.dataset.rowKey;
		check(visible(destinationId)?.contains(document.activeElement) && !following(),
			`Shift+Tab did not navigate to root:${destinationId}; focused ${focusedRow ?? document.activeElement?.tagName}, Follow ${following()}, scroll ${reader.scrollTop}`);
		const scroll = reader.scrollTop;
		await reply(late, targetPage);
		check(reader.scrollTop === scroll && visible(destinationId)?.contains(document.activeElement) && !visible("paged-human"), "The late prompt page replaced a newer keyboard navigation");
	});

	await step("Find input and match navigation supersede a pending prompt lookup before Find returns", async () => {
		for (const action of ["input", "Next match", "Previous match"]) {
			snapshot(`find-race-${action}`, { transcriptPage: page(101, laterOutput("find-race-tail"), beforeTail, null) });
			const find = el<HTMLElement & { value: string }>(".find-input");
			find.value = action === "input" ? "" : "A match in older history";
			document.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
			await settle();
			const scroll = reader.scrollTop;
			const mark = posted.length;
			button.click();
			const late = requestFrom(mark, beforeTail);
			if (action === "input") {
				find.value = "A match in older history";
				find.dispatchEvent(new Event("input", { bubbles: true }));
			} else el(`[aria-label="${action}"]`).click();
			await reply(late, targetPage);
			check(reader.scrollTop === scroll && following() && !visible("paged-human"), `${action} let the superseded prompt result change the reader`);
			el('[aria-label="Close find"]').click();
			await settle();
		}
	});

	await step("a reconnect snapshot supersedes the last human prompt received live", () => {
		const prior = user("prior-live-user", 30, "Prompt before disconnect");
		snapshot("reconnect", { transcriptPage: page(0, [output("before-live-user")], null, null) });
		live(prior);
		send({ type: "connection", connected: false });
		const next = user("reconnected-user", 20, "Prompt from restored history");
		snapshot("reconnect", { transcriptPage: { ...page(0, [output("before-live-user"), prior, next, ...laterOutput("reconnected-tail")], null, null), generation: generation + 1 } });
		button.click();
		check(visible("reconnected-user") && !following(), "A stale live prompt outranked the newer prompt in the restored tail");
	});
	return results;
}

test("last user prompt navigation in the production webview", async t => {
	const chromium = process.env.CHROMIUM_BIN ?? (process.env.PATH ?? "").split(path.delimiter)
		.flatMap(dir => ["chromium", "chromium-browser", "google-chrome", "chrome.exe"].map(name => path.join(dir, name)))
		.find(file => fs.existsSync(file));
	assert.ok(chromium, "Chromium is required; set CHROMIUM_BIN to its executable");
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-last-prompt-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	copyBrowserWebview(dir);
	fs.copyFileSync(path.resolve("src/webview/style.css"), path.join(dir, "webview.css"));
	fs.writeFileSync(path.join(dir, "assertions.js"), [
		`void (${checkLastPrompt.toString()})().then(`,
		'  results => { document.getElementById("test-result").textContent = JSON.stringify(results); },',
		'  error => { document.getElementById("test-result").textContent = JSON.stringify([{ name: "browser fixture setup", error: error.stack }]); },',
		");", "",
	].join("\n"));
	const file = path.join(dir, "index.html");
	fs.writeFileSync(file, [
		"<!doctype html>", '<meta charset="utf-8">', '<link rel="stylesheet" href="webview.css">',
		"<style>body { padding-block: 4px 80px; } .main { flex: 0 0 280px; } #test-result { display:none; }</style>",
		'<div id="app"></div><pre id="test-result">PENDING</pre>',
		"<script>",
		'let stored = { transcriptReader: { offset: 0, pageAnchor: "prompt/1/10/0/11", key: "root:saved-reader", conversation: "paged-chat" } };',
		"window.testPosted = []; window.testFrames = new Map(); let frameId = 0;",
		"window.acquireVsCodeApi = () => ({ getState: () => stored, setState: next => { stored = next; }, postMessage: message => window.testPosted.push(message) });",
		"window.requestAnimationFrame = callback => { const id = ++frameId; window.testFrames.set(id, callback); return id; };",
		"window.cancelAnimationFrame = id => window.testFrames.delete(id);",
		"</script>", '<script src="webview.js"></script>', '<script src="assertions.js"></script>', "",
	].join("\n"));
	const profile = path.join(dir, "profile");
	const url = pathToFileURL(file).href;
	const steps: BrowserStep[] = ([
		["Tab", "Tab", "Tab", 9, 0], ["Shift+Tab", "Tab", "Tab", 9, 8], ["Enter", "Enter", "Enter", 13, 0], ["Space", " ", "Space", 32, 0],
	] as const).map(([name, key, code, windowsVirtualKeyCode, modifiers]) => [name, "Input.dispatchKeyEvent", {
		type: key === "Tab" ? "rawKeyDown" : "keyDown", key, code, windowsVirtualKeyCode, modifiers,
		...(key === "Tab" ? {} : { text: key === "Enter" ? "\r" : " ", unmodifiedText: key === "Enter" ? "\r" : " " }),
	}]);
	const controller = new AbortController();
	const result = readBrowserResult(chromium, url, profile, "#test-result");
	const driver = driveBrowser(url, profile, steps, controller.signal).catch(error => { if (!controller.signal.aborted) throw error; });
	const [text] = await Promise.all([result.finally(() => controller.abort()), driver]);
	const results = JSON.parse(text) as CaseResult[];
	assert.ok(results.length > 0);
	for (const item of results) await t.test(item.name, () => assert.equal(item.error, undefined, item.error));
});
