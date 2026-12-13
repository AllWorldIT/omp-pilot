// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Requires Chromium: CHROMIUM_BIN=/path/to/chromium TEST_FILTER=tool-presentations.browser npm run test:unit
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type * as Esbuild from "esbuild";
import type { VscodeButton } from "@vscode-elements/elements";
import type { renderToolPresentation } from "../../src/webview/components/transcript/tool-presentations";
import type { renderReadView } from "../../src/webview/components/transcript/read-view";
import { driveBrowser, readBrowserResult, type BrowserStep } from "../browser-result";

function chromium(): string {
	if (process.env.CHROMIUM_BIN) return process.env.CHROMIUM_BIN;
	const names = process.platform === "win32" ? ["chrome.exe", "chromium.exe"] : ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable"];
	const candidates = (process.env.PATH ?? "").split(path.delimiter).flatMap(dir => names.map(name => path.join(dir, name)));
	candidates.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium");
	for (const base of [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA]) if (base) candidates.push(path.join(base, "Google", "Chrome", "Application", "chrome.exe"));
	const executable = candidates.find(candidate => {
		try { fs.accessSync(candidate, fs.constants.X_OK); return true; } catch { return false; }
	});
	assert.ok(executable, "Chromium is required for tool-presentation behavior coverage; set CHROMIUM_BIN (no test skip).");
	return executable;
}

async function browserAssertions(scenario: string): Promise<void> {
	const result = document.getElementById("test-result")!;
	try {
		function check(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(message); }
		function browserStep(step: string): Promise<void> {
			const { promise, resolve } = Promise.withResolvers<void>();
			document.addEventListener("test-browser-step", () => resolve(), { once: true });
			document.documentElement.dataset.browserStep = step;
			return promise;
		}
		const render = Reflect.get(window, "renderToolPresentation") as typeof renderToolPresentation;
		const sent = Reflect.get(window, "testSent") as Record<string, unknown>[];
		const host = document.getElementById("host")!;
		function text(): string { return host.textContent ?? ""; }
		function contains(expected: string): void { check(text().includes(expected), `Missing ${expected}: ${text()}`); }
		function link(expectedPath: string, line?: string, column?: string): HTMLElement {
			const item = [...host.querySelectorAll<HTMLElement>(".file-link")].find(item => item.dataset.path === expectedPath && (line === undefined || item.dataset.line === line));
			check(item, `Missing location ${expectedPath}:${line}`);
			if (column !== undefined) check(item.dataset.col === column, "Column was lost");
			return item;
		}
		switch (scenario) {
			case "read": {
				const read = Reflect.get(window, "renderReadView") as typeof renderReadView;
				const action = document.createElement("div");
				document.body.append(action);
				const scope = { cwd: "/repo", home: "/home/dev", fileLinks: true };
				const batch = read(host, action, { ...scope, args: { path: "a;b;c;https://example.com" }, details: {
					displayReadTargets: ["a", null, "b:7-9", "c", "https://example.com"],
					displayReadTargetLinks: ["/repo/a", null, "/repo/b", null, null],
					notes: ["Could not read c: no such file"],
				} });
				check(batch.summary === "4 targets" && batch.failures === 1, "Mixed read failed to distinguish failed from non-file targets");
				contains("https://example.com"); contains("Could not read c");
				link("/repo/a"); link("/repo/b", "7");
				check(host.querySelectorAll(".file-link, .ext-link").length === 2 && action.hidden, "Missing targets acquired a guessed link or batch action");
				check(!batch.useOriginalDisclosure && sent.length === 0, "Combined output should use the generic fallback without side effects");
				const joined = "Batch notice\n\nfirst file\n\nlast row in first file\n\nsecond file";
				const mappedDetails = {
					displayReadTargets: ["a", "b"], displayReadTargetLinks: ["/repo/a", "/repo/b"],
					spotlight: { outChars: joined.length, original: { url: "artifact://1", shapedUrl: "artifact://2", lines: 4, windows: [{ at: 0, lines: 3, path: "/repo/a" }, { at: 3, lines: 1, path: "/repo/b" }], map: [null, null, 1, 2, 3, null, 4] } },
				};
				const mapped = read(host, action, { ...scope, args: { path: "a; b" }, content: joined, details: mappedDetails });
				const sources = host.querySelectorAll(".read-targets .read-source pre");
				check(mapped.useOriginalDisclosure && sources[0]?.textContent === "first file\n\nlast row in first file" && sources[1]?.textContent === "second file", "Explicit read map lost a source boundary or a file's blank line");
				check(host.querySelector('[aria-label="Unattributed read output"] pre')?.textContent?.includes("Batch notice"), "Unattributed notes must remain visible");
				check([...host.querySelectorAll(".read-artifact code")].map(el => el.textContent).join(";") === "artifact://1;artifact://2", "Artifact references need distinct sections");
				const heldOut = read(host, action, { ...scope, args: { path: "a; b" }, content: joined, details: { ...mappedDetails, spotlight: { ...mappedDetails.spotlight, holdout: true } } });
				check(heldOut.fallbackLabel === "Combined read output" && !host.querySelector(".read-targets .read-source pre"), "Held-out map must not attribute delivered content");
				const source = read(host, action, { ...scope, args: { path: "https://example.com/path" }, details: { kind: "url" } });
				check(source.summary === "https://example.com/path" && !!action.querySelector('.ext-link[data-url="https://example.com/path"]'), "Explicit URL lost its separate source action");
				check(!action.querySelector(".file-link") && sent.length === 0, "URL was treated as a file or opened automatically");
				const args = { path: "src/a.ts" };
				const blank = read(host, action, { ...scope, args, content: "18|", details: { displayContent: { text: "", startLine: 18, lineNumbers: [18] } } });
				check(blank.useOriginalDisclosure && blank.summary === "src/a.ts · line 18" && host.querySelector(".read-code-row code")?.textContent === "", "A mapped single blank row was lost");
				const empty = read(host, action, { ...scope, args, content: "", details: { displayContent: { text: "", startLine: 1, lineNumbers: [] } } });
				check(empty.summary === "src/a.ts" && !host.querySelector(".read-gutter"), "An empty projection acquired a source line");
				const notice = "[Range 51 is beyond end of file (50 lines total); skipped]";
				const hash = read(host, action, { ...scope, args, content: `[src/a.ts#ABCD]\n18:${notice}\n19:\n${notice}`, details: {
					rowPrefixes: true, displayContent: { text: `${notice}\n`, startLine: 18, lineNumbers: [18, 19] },
				} });
				check(hash.useOriginalDisclosure && host.querySelector(".read-notices pre")?.textContent === notice, "The hashline body did not separate appended diagnostics");
				check(host.querySelector(".read-code-row code")?.textContent === notice && hash.summary.endsWith("lines 18–19"), "Warning-shaped source or a final blank row was lost");
				const raw = read(host, action, { ...scope, args, content: notice, details: { raw: true, notes: ["Raw read diagnostic"] } });
				check(!raw.useOriginalDisclosure && host.querySelector(".read-notes")?.textContent === "Raw read diagnostic", "Structured raw diagnostic depended on optional output");
				const legacy = read(host, action, { ...scope, args, content: "body", details: { displayContent: { text: "body", startLine: 18 } } });
				check(!legacy.useOriginalDisclosure && !host.querySelector(".read-gutter"), "A start line alone became evidence of returned coverage");
				break;
			}
			case "grep": {
				render(host, "grep", { pattern: "needle" }, { details: { cwd: "/repo", fileCount: 2, matchCount: 4, fileMatches: [{ path: "a.ts", count: 3 }, { path: "b.ts", count: 1 }], missingPaths: ["missing"], binaryMatches: ["binary.dat"] } }, "done");
				contains("needle"); contains("matchCount: 4"); contains("a.ts · 3 matches"); contains("Missing path: missing");
				link("/repo/a.ts"); link("/repo/b.ts"); link("/repo/binary.dat");
				break;
			}
			case "glob": {
				render(host, "glob", { path: "src/**" }, { details: { cwd: "/repo", files: ["src/a.ts", "src/z.ts"], fileCount: 2, timedOut: true } }, "done");
				contains("timedOut: true"); link("/repo/src/a.ts"); link("/repo/src/z.ts");
				break;
			}
			case "find": {
				render(host, "find", { query: "find behavior" }, { details: { cwd: "/repo", coverage: "partial", hits: [{ rel: "src/a.ts", ranges: [{ start: 10, end: 15, p: 0.9, snippet: "fallback owns snippet" }, { start: 70, end: 72, p: 0.8, snippet: "last" }] }] } }, "done");
				contains("coverage: partial"); link("/repo/src/a.ts", "10"); link("/repo/src/a.ts", "70");
				check(!text().includes("fallback owns snippet"), "Location summary duplicated source content");
				break;
			}
			case "diagnostics": {
				const content = ["# src/", "## nested/", "### a.ts", "  12:5 [error] [typescript] unexpected hostile <img src=https://invalid.test/probe>", "  90:2 [warning] last warning", "other.ts:4:3 [hint] hint"].join("\n");
				render(host, "lsp", { action: "diagnostics" }, { details: { action: "diagnostics", success: false, serverName: "typescript" }, content: [{ type: "text", text: content }] }, "error");
				contains("Diagnostics · error"); contains("success: false");
				link("src/nested/a.ts", "12", "5"); link("src/nested/a.ts", "90", "2"); link("other.ts", "4", "3");
				check(!host.querySelector("img"), "Diagnostics created active markup");
				break;
			}
			case "locations": {
				render(host, "lsp", { action: "references" }, { details: { action: "references", success: true }, content: [{ type: "text", text: ["Found 2 reference(s):", "  src/a.ts:10:2", "    10: source remains in fallback", "  src/b.ts:100:7"].join("\n") }] }, "done");
				link("src/a.ts", "10", "2"); link("src/b.ts", "100", "7");
				check(!text().includes("source remains"), "References duplicated source context");
				break;
			}
			case "task": {
				const id = 'Child"].strange';
				const original = document.createElement("details"); original.className = "subagent"; original.dataset.agentId = id;
				const wrong = document.createElement("details"); wrong.className = "subagent"; wrong.dataset.agentId = id; document.body.append(wrong);
				original.append(document.createElement("summary")); document.body.append(original);
				const assignment = "Inspect source then report the result.";
				const owned = [{ id, index: 0, getTarget: () => original, text: assignment }];
				const args = { name: id, task: assignment };
				const result = { details: { progress: [{ id, agent: "scout", status: "running", currentTool: "read" }] } };
				render(host, "task", args, result, "running", true, []);
				check(!host.querySelector(".tool-agent-link") && text().includes(assignment), "Unrelated same-ID row hid the supplied brief or became a target");
				render(host, "task", args, result, "running", true, owned);
				check(!text().includes(assignment), "A matching owned child duplicated the task brief");
				contains("At launch: status: running"); host.querySelector<VscodeButton>(".tool-agent-link")!.click();
				check(original.open && !wrong.open, "Task link guessed ancestry or missed stable original ID");
				render(host, "task", args, { details: { progress: [{ id, status: "running" }], results: [{ id, agent: "scout", exitCode: 1, output: "full failure fallback", durationMs: 50 }], totalDurationMs: 62_000 } }, "error", true, owned);
				contains("exitCode: 1 · duration: 50ms"); contains("total duration: 1m2s");
				check(!text().includes("status: running") && !text().includes("full failure fallback"), "Final task retained stale progress or duplicated result");
				break;
			}
			case "task-brief": {
				const literal = ["  # not Markdown  ", "", "  <img src=https://invalid.test/probe> [link](agent://peer)", "\tlast line  ", ""].join("\n");
				render(host, "task", { task: literal }, undefined, "pending");
				contains("Task brief");
				(Reflect.get(window, "linkify") as (el: HTMLElement) => void)(host);
				const single = host.querySelector(".task-brief-text");
				check(single?.textContent === literal && !single.children.length, "The original brief was shortened, normalized or interpreted");
				const first = document.createElement("details"); document.body.append(first);
				const matched = "Repeated batch brief";
				const assignments = [{ id: "worker", index: 1, getTarget: () => first, text: matched }];
				render(host, "task", { context: "Full shared context", tasks: [{ name: "other", task: matched }, { task: matched }, { steps: [" First step ", "Second step"] }] }, undefined, "running", true, assignments);
				contains("Shared context"); contains("Task brief · other"); contains("Task brief · Task 3");
				const payloads = [...host.querySelectorAll(".task-brief-text")].map(node => node.textContent);
				check(payloads.length === 3 && payloads[0] === "Full shared context" && payloads[1] === matched && payloads[2] === "## Step 1\n First step \n\n## Step 2\nSecond step", "Batch items were associated by text rather than explicit index, or a brief was lost");
				check(host.querySelectorAll(".tool-agent-link").length === 1, "Only the existing child assignment should link");
				render(host, "task", { steps: [" First step ", "Second step"] }, undefined, "running", true,
					[{ id: "worker", index: 0, getTarget: () => first, text: "## Step 1\nFirst step\n## Step 2\nSecond step" }]);
				check(!host.querySelector(".task-brief-text") && host.querySelector(".tool-agent-link"), "The existing child already shows every supplied step");
				break;
			}
			case "wait": {
				const prefix = "Validate the retained background job output and confirm the original result ".repeat(2);
				const original = document.createElement("details");
				const title = document.createElement("summary");
				title.textContent = "Original task";
				original.append(title);
				function originalTarget(id: string): (() => HTMLElement) | undefined {
					if (id !== "Original") return;
					return () => {
						document.body.append(original);
						return original;
					};
				}
				const details = { op: "wait", interrupted: true, jobs: [
					{ id: "collision", type: "task", agentUrlId: "Original", status: "cancelled", label: "task result", resultText: "raw result only" },
					{ id: "shell", type: "bash", status: "failed", exitCode: 2, label: "make test-long", intent: `${prefix}for Linux`, stage: "Linking Linux artifacts", meta: { truncation: { artifactId: "17" } } },
					{ id: "second", type: "bash", status: "completed", intent: `${prefix}for Windows`, stage: "Signing Windows binaries" },
					{ id: "reference", type: "bash", label: "echo local://other.log" },
				], agents: [{ id: "Idle", live: false, activity: "accepted" }] };
				render(host, "wait", {}, { details }, "done", true, [], originalTarget);
				contains("Cancelled"); contains("Failed · exit 2"); contains("No active turn");
				const disclosure = host.closest("details")!;
				const summary = disclosure.querySelector("summary")!;
				summary.focus();
				await browserStep("Enter");
				check(disclosure.open, "Enter did not expand the narrow wait card");
				const target = host.querySelector<VscodeButton>('[data-agent-target="Original"]');
				check(target && !original.isConnected, "The known agent should link without requiring mounted DOM");
				check(!host.querySelector('[data-agent-target="Idle"], [data-agent-target="shell"]') && !text().includes("raw result only"), "Wait rows invented a navigation target or copied full output");
				await target.updateComplete;
				const state = () => `active=${document.activeElement?.outerHTML.slice(0, 180)}, wait open=${disclosure.open}, original mounted=${original.isConnected}, original open=${original.open}, target tabindex=${target.getAttribute("tabindex")}, target bounds=${JSON.stringify(target.getBoundingClientRect())}`;
				await browserStep("Tab");
				check(document.activeElement === target, `Tab did not reach the original-agent button: ${state()}`);
				await browserStep("Enter");
				check(original.open && document.activeElement === title, `Enter did not reveal the original through its ownership callback: ${state()}`);
				const labels = host.querySelectorAll<HTMLElement>(".wait-label");
				for (const [label, end] of [[labels[1], "for Linux · Linking Linux artifacts"], [labels[2], "for Windows · Signing Windows binaries"]] as const) {
					const source = label.firstChild;
					check(source instanceof Text && source.data.endsWith(end), `Missing the distinguishing intent suffix and stage: ${end}`);
					const suffix = new Range();
					suffix.setStart(source, source.length - end.length);
					suffix.setEnd(source, source.length);
					const bounds = label.getBoundingClientRect();
					const lines = [...suffix.getClientRects()];
					check(label.checkVisibility() && label.scrollWidth <= label.clientWidth + 1 && lines.length > 0 && lines.every(line => line.left >= bounds.left - 1 && line.right <= bounds.right + 1 && line.bottom <= bounds.bottom + 1), `Expanded wait row clipped ${end}: width=${label.clientWidth}/${label.scrollWidth}, bounds=${JSON.stringify(bounds)}, suffix=${JSON.stringify(lines)}`);
				}
				const logs = host.querySelectorAll<HTMLElement>(".ext-link");
				check(logs.length === 1 && logs[0].textContent === "Open log", "A command label alone must not create an Open log action");
				const logBox = logs[0].getBoundingClientRect();
				const waitBox = disclosure.getBoundingClientRect();
				check(logs[0].checkVisibility() && logBox.width + 1 >= logs[0].scrollWidth && logBox.right <= waitBox.right, `Open log was clipped by long intents: log=${JSON.stringify(logBox)}, wait=${JSON.stringify(waitBox)}`);
				target.focus();
				await browserStep("Tab");
				check(document.activeElement === logs[0], "Tab did not reach Open log in the expanded wait card");
				render(host, "wait", {}, { details: { ...details, jobs: details.jobs.map(job => ({ ...job, durationMs: 5000 })) } }, "done", true, [], originalTarget);
				check(document.activeElement === logs[0], "Updating reported job time lost focus on its log");
				await browserStep("Enter");
				check(sent.at(-1)?.type === "openLink" && sent.at(-1)?.url === "local://17.log", "Open log did not route the reported output spill");
				break;
			}
			case "todo": {
				render(host, "todo", {}, { details: { op: "view", storage: "session", phases: [{ name: "Phase 5", tasks: [{ content: "first", status: "completed" }, { content: "last", status: "abandoned" }] }] } }, "done");
				contains("Phase 5"); contains("completed · first"); contains("abandoned · last");
				break;
			}
			case "ask": {
				render(host, "ask", { html: '<form><h2>Pick a sample label</h2><p>Choose a safe display label.</p><fieldset><legend>Sample label</legend><label><input type="radio" name="label" value="SECRET-RAW" checked>Round label</label><label><input type="radio" name="label" value="secret-raw-2">Square label</label><input type="hidden" name="secret" value="HIDDEN-SECRET"><label>Password <input type="password" name="password" value="PASSWORD-SECRET"></label><label>Release name <input name="release" value="PREFILL-SECRET"></label><label>Color <select name="color"><option value="red">Red</option><option hidden value="hidden">Hidden option</option><option value="blue">Blue</option></select></label><div hidden>Hidden parent secret</div><div aria-hidden="true">Aria hidden secret</div></fieldset></form>' }, { details: { answers: [{ name: "label", question: "Sample label", answer: "Square label" }], timedOut: true } }, "done");
				contains("Pick a sample label"); contains("Choose a safe display label."); contains("Sample label"); contains("Round label"); contains("Square label"); contains("Release name"); contains("Color"); contains("Red"); contains("Blue");
				check(host.querySelector('.question-summary-item:has(.question-summary-answer) .question-summary-heading')?.textContent === "Sample label" && host.querySelector(".question-summary-answer")?.textContent === "Square label", "Timeout display answer was not paired with its prompt"); contains("not a user choice");
				check(!host.querySelector("form,img,input,select,textarea,button,[role=button],script"), "Question summary instantiated untrusted HTML or an answer control");
				check(!/SECRET-RAW|HIDDEN-SECRET|PASSWORD-SECRET|PREFILL-SECRET|Hidden option|Hidden parent secret|Aria hidden secret|script secret/.test(host.textContent ?? ""), "Question summary retained raw values or hidden markup");
				check(host.querySelectorAll(".question-summary-choices > li").length === 4, "Question summary choices were not projected as plain text");
				render(host, "ask", { questions: [{ id: "q1", header: "Delivery", question: "Where should it go?", options: [{ label: "Preview", value: "secret-value", description: "private description" }, { label: "Production", value: "secret-value-2" }] }] }, undefined, "running");
				const summary = host.querySelector<HTMLElement>(".question-summary");
				check(summary?.querySelector(".question-summary-prompt")?.textContent === "Where should it go?", "Structured ask question was not projected");
				check(Array.from(summary.querySelectorAll(".question-summary-choices > li"), item => item.textContent).join(",") === "Preview,Production", "Structured ask choices were not projected in order");
				check(!/secret-value|private description/.test(summary.textContent ?? "") && !summary.querySelector("input,button,form"), "Structured ask leaked raw values or controls");
				break;
			}
			case "eval": {
				render(host, "eval", {}, { details: { cells: [{ index: 0, title: "Cell", language: "js", status: "error", durationMs: 40, exitCode: 1, output: "full output only in fallback" }], async: { jobId: "bg-eval", type: "eval", state: "cancelled" }, isError: true } }, "error");
				contains("title: Cell"); contains("status: error · duration: 40ms"); contains("state: cancelled"); check(!text().includes("full output"), "Eval duplicated output pane");
				break;
			}
			case "bash": {
				render(host, "bash", { command: "command in args fallback" }, { details: { cwd: "/repo", timedOut: true, exitCode: 3, timeoutSeconds: 30, wallTimeMs: 241.01808999999976, async: { jobId: "bg-shell", type: "bash", state: "running" }, service: { name: "web", state: "starting", ready: false, timedOut: true, pid: 123 } } }, "running");
				contains("timedOut: true · timeout: 30s · wall time: 241ms");
				contains("state: running"); contains("ready: false"); contains("pid: 123"); check(!text().includes("command in args"), "Shell duplicated command");
				render(host, "bash", {}, { details: { async: { jobId: "bg-shell", type: "bash", state: "failed" }, exitCode: 3 } }, "error");
				contains("state: failed"); contains("exitCode: 3");
				check(!/timeout:|wall time:/.test(text()), "Missing shell durations retained stale values");
				break;
			}
			case "stable-dom": {
				const read = Reflect.get(window, "renderReadView") as typeof renderReadView;
				const action = document.createElement("div");
				document.body.append(action);
				const args = { path: "src/a.ts:40-50" };
				const scope = { cwd: "/repo", home: "/home/dev", fileLinks: true };
				read(host, action, { ...scope, args });
				const original = action.querySelector<HTMLElement>(".file-link");
				check(original, "Requested range has no file action");
				original.focus();
				read(host, action, { ...scope, args, content: ["42|  first", "…", "49|\tlast  ", "50|"].join("\n"), details: {
					resolvedPath: "/repo/src/actual.ts", displayContent: { text: ["  first", "…", "\tlast  ", ""].join("\n"), startLine: 42, lineNumbers: [42, null, 49, 50] },
				} });
				check(document.activeElement === original, "Resolving the target stole focus from its file action");
				original.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
				check(sent.at(-1)?.type === "openFile" && sent.at(-1)?.path === "/repo/src/actual.ts" && sent.at(-1)?.line === 42, "Focused action opened the requested path or line instead of the returned location");
				break;
			}
			case "hostile-and-unknown": {
				const hostile = '<img src="https://invalid.test/implicit" onerror="window.compromised=true"><script>window.compromised=true</script>' + "x".repeat(100_000) + "LAST-COMPLETE-MARKER";
				const html = `<form><label>${hostile.replaceAll("<", "&lt;")}<input name="message"></label></form>`;
				render(host, "ask", { html }, { details: { answers: [{ name: "message", question: hostile, answer: hostile }] } }, "done");
				check(host.querySelector(".question-summary-prompt")?.textContent === hostile, "Hostile prompt was clipped or interpreted as HTML");
				check(host.querySelector(".question-summary-answer")?.textContent === hostile, "Hostile answer was clipped or interpreted as HTML");
				check(!host.querySelector("img,script,iframe,video,audio,object,embed,link") && !Reflect.get(window, "compromised"), "Hostile content became executable or fetched remotely");
				check(!performance.getEntriesByType("resource").some(entry => entry.name.startsWith("https://invalid.test/")), "Presentation caused an implicit remote request");
				render(host, "unsupported_runtime_family", {}, { details: { unknown: hostile } }, "done");
				check(!host.childNodes.length, "Unknown family displaced the owner's generic fallback");
				break;
			}
			default: throw new Error(`Unknown scenario ${scenario}`);
		}
		result.textContent = "PASS";
	} catch (error) { result.textContent = `FAIL: ${error instanceof Error ? error.stack : String(error)}`; }
}

test("tool presentations render verified upstream metadata in the browser", async t => {
	const executable = chromium();
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-tool-presentations-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const { build } = createRequire(import.meta.url)("esbuild") as typeof Esbuild;
	await build({ stdin: { contents: ['import "./src/webview/controls";', 'import { renderToolPresentation } from "./src/webview/components/transcript/tool-presentations";', 'import { renderReadView } from "./src/webview/components/transcript/read-view";', 'import { installLinkHandler, linkify } from "./src/webview/links";', 'installLinkHandler(); Reflect.set(window, "renderToolPresentation", renderToolPresentation); Reflect.set(window, "renderReadView", renderReadView); Reflect.set(window, "linkify", linkify);'].join("\n"), resolveDir: process.cwd(), loader: "ts" }, outfile: path.join(dir, "presentations.js"), bundle: true, platform: "browser", target: "es2022", format: "iife", logLevel: "silent" });
	fs.copyFileSync(path.resolve("src/webview/style.css"), path.join(dir, "webview.css"));
	for (const scenario of ["read", "grep", "glob", "find", "diagnostics", "locations", "task", "task-brief", "wait", "todo", "ask", "eval", "bash", "stable-dom", "hostile-and-unknown"]) {
		await t.test(`renderToolPresentation.${scenario}: visible metadata, safe controls and owner fallback separation`, async () => {
			// External scripts preserve literal </script> in hostile-content fixtures.
			fs.writeFileSync(path.join(dir, `${scenario}.js`), `(${browserAssertions.toString()})(${JSON.stringify(scenario)});`);
			const host = scenario === "wait" ? '<details class="tool" style="width:220px"><summary>Wait</summary><div id="host"></div></details>' : '<div id="host"></div>';
			const html = ["<!doctype html>", '<meta charset="utf-8">', ...(scenario === "wait" ? ['<link rel="stylesheet" href="webview.css">'] : []), host, '<pre id="test-result">PENDING</pre>', "<script>", "window.addEventListener('error',event=>{document.getElementById('test-result').textContent='FAIL: '+event.message});", "window.testSent=[];window.acquireVsCodeApi=()=>({postMessage(message){window.testSent.push(message)},getState(){},setState(){}});", "</script>", '<script src="presentations.js"></script>', `<script src="${scenario}.js"></script>`, ""].join("\n");
			const file = path.join(dir, `${scenario}.html`); fs.writeFileSync(file, html);
			const page = pathToFileURL(file).href;
			const profile = path.join(dir, scenario);
			const controller = new AbortController();
			const browserResult = readBrowserResult(executable, page, profile, "#test-result");
			const steps: BrowserStep[] = [
				["Enter", "Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r", unmodifiedText: "\r" }],
				["Tab", "Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 }],
			];
			const driving = scenario === "wait" ? driveBrowser(page, profile, steps, controller.signal).catch(error => { if (!controller.signal.aborted) throw error; }) : undefined;
			const [result] = await Promise.all([browserResult.finally(() => controller.abort()), driving]);
			assert.equal(result, "PASS", result);
		});
	}
});
