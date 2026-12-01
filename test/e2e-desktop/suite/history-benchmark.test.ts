// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as assert from "node:assert/strict";
import { createReadStream } from "node:fs";
import { appendFile, stat } from "node:fs/promises";
import * as path from "node:path";
import { createInterface } from "node:readline";
import * as vscode from "vscode";
import { writeHistoryFixtures } from "./history-fixture";
import { type ChatProbe, DevTools, sampleMemory } from "./history-probe";
import { env, joinEditorGroups, pidAlive, readMeta, waitFor } from "./util";

const revisions = 120;
const paceMs = 16;
const subagents = 50;
const workerIds = Array.from({ length: subagents }, (_, index) => `BenchWorker${String(index + 1).padStart(2, "0")}`);
const prompt = `benchmark-stream ${revisions} ${paceMs} ${subagents}`;
const toolCommand = "printf 'history benchmark'";

interface Fixture {
	id: string;
	rows: number;
	bytes: number;
	file: string;
	ompSessionId: string;
}

interface ColdView {
	mountedRows: number;
	hasEarlierPage: boolean;
	canJumpToStart: boolean;
	tail: string | null;
	replayMs: number;
}

interface LiveView {
	headings: (string | null)[];
	toolStatus: string | null;
	toolResult?: string;
	workers: { id: string; status: string | undefined; reply: string | null | undefined; output: string | undefined; toolOutput: string | undefined }[];
	assistantIngress: number;
	toolIngress: number;
	resets: number;
	hidden: boolean;
	inputToFirstAssistantMs: number;
	inputToCompleteMs: number;
	frameSamples: number;
	p95FrameGapMs: number | null;
	maxFrameGapMs: number | null;
}

interface LiveProbeState {
	dispose(): void;
	result?: Omit<LiveView, "workers">;
	state?: string;
}

/** Runs in the actual webview via CDP. Observe the work; do not change app state. */
function observeLive(doc: Document, command: string): boolean {
	const view = doc.defaultView as (Window & typeof globalThis & { __pilotHistoryBenchmark?: LiveProbeState }) | null;
	const transcript = doc.querySelector(".transcript");
	const input = doc.querySelector("vscode-textarea.input");
	const textarea = input?.shadowRoot?.querySelector("textarea");
	if (!view || !transcript || !input || !textarea) return false;
	const probe: LiveProbeState = { dispose: () => dispose() };
	let started: number | undefined;
	let firstAssistant: number | undefined;
	let terminalHeadings: LiveView["headings"] | undefined;
	let lastFrame: number | undefined;
	let completeFrame = false;
	let assistantEnded = false;
	let settled = false;
	let toolId: string | undefined;
	let terminalToolStatus: string | null = null;
	let toolResult: string | undefined;
	let assistantIngress = 0;
	let toolIngress = 0;
	let resets = 0;
	const follow = doc.querySelector(".follow-output");
	let hidden = doc.hidden;
	let frame = 0;
	const gaps: number[] = [];
	const headingSelector = ":scope > .blocks > [data-kind=text] h3";
	const assistantObserver = new view.MutationObserver(() => {
		if (started === undefined || (!assistantIngress && !assistantEnded) || terminalHeadings) return;
		for (let row = transcript.lastElementChild; row; row = row.previousElementSibling) {
			if (!row.matches(".msg.assistant:not(.sa-entry)")) continue;
			if (row.querySelector(headingSelector)?.textContent !== "Benchmark revision 1") continue;
			firstAssistant ??= view.performance.now();
			if (row.querySelector(":scope > .msg-actions")) {
				// Virtualization may unmount this row before the other terminal evidence arrives.
				terminalHeadings = Array.from(row.querySelectorAll(headingSelector), heading => heading.textContent);
				assistantObserver.disconnect();
			}
			break;
		}
	});
	const onKey = (event: KeyboardEvent) => {
		if (event.key !== "Enter" || started !== undefined || !event.composedPath().includes(input)) return;
		started = view.performance.now();
		// A row can mount and unmount between two rAF samples. Record actual DOM updates separately.
		assistantObserver.observe(transcript, { subtree: true, childList: true });
	};
	const visibility = () => { hidden ||= doc.hidden; };
	const onMessage = ({ data }: MessageEvent) => {
		if (started === undefined) return;
		if (data?.type === "init" || data?.type === "reset") resets++;
		const events = data?.type === "event" ? [data.ev] : data?.type === "events" ? data.events : [];
		for (const event of events) {
			if (event?.type === "tool_execution_start" && event.args?.command === command) toolId = event.toolCallId;
			if (toolId && event?.toolCallId === toolId) {
				if (event.type === "tool_execution_update") toolIngress++;
				if (event.type === "tool_execution_end") toolResult = event.result?.content?.[0]?.text;
			}
			if ((event?.type === "message_end" || event?.type === "message_update") && event.message?.role === "assistant"
				&& event.message.content?.[0]?.text?.startsWith("### Benchmark revision ")) {
				if (event.type === "message_end") assistantEnded = true;
				else assistantIngress++;
			}
			if (event?.type === "session_settled") settled = true;
		}
	};
	const dispose = () => {
		view.cancelAnimationFrame(frame);
		assistantObserver.disconnect();
		doc.removeEventListener("keydown", onKey, true);
		doc.removeEventListener("visibilitychange", visibility);
		view.removeEventListener("message", onMessage, true);
		delete view.__pilotHistoryBenchmark;
	};
	const onFrame = (timestamp: number) => {
		if (started !== undefined) {
			if (lastFrame !== undefined) gaps.push(timestamp - lastFrame);
			lastFrame = timestamp;
			if (toolId && toolResult !== undefined && terminalToolStatus !== "done") {
				terminalToolStatus = transcript.querySelector(`details[data-tool-call-id=${JSON.stringify(toolId)}]`)?.getAttribute("data-status") ?? null;
			}
			probe.state = `settled=${settled} toolResult=${toolResult !== undefined} toolStatus=${terminalToolStatus} assistantEnded=${assistantEnded} assistantIngress=${assistantIngress} firstAssistant=${firstAssistant === undefined ? undefined : firstAssistant - started} terminalHeadings=${terminalHeadings?.length} following=${follow?.getAttribute("aria-pressed")} resets=${resets}`;
			if (settled && assistantEnded && toolResult !== undefined && terminalToolStatus === "done" && terminalHeadings && firstAssistant !== undefined) {
				// A callback after the previous eligible frame gives the renderer a paint opportunity.
				if (completeFrame) {
					gaps.sort((a, b) => a - b);
					probe.result = {
						headings: terminalHeadings,
						toolStatus: terminalToolStatus, toolResult, assistantIngress, toolIngress, resets, hidden,
						inputToFirstAssistantMs: firstAssistant - started,
						inputToCompleteMs: view.performance.now() - started,
						frameSamples: gaps.length, p95FrameGapMs: gaps[Math.ceil(gaps.length * 0.95) - 1] ?? null,
						maxFrameGapMs: gaps.at(-1) ?? null,
					};
					return;
				}
				completeFrame = true;
			}
		}
		frame = view.requestAnimationFrame(onFrame);
	};
	view.__pilotHistoryBenchmark = probe;
	view.addEventListener("message", onMessage, true);
	doc.addEventListener("keydown", onKey, true);
	doc.addEventListener("visibilitychange", visibility);
	frame = view.requestAnimationFrame(onFrame);
	return true;
}

async function readWorkerRows(doc: Document, workerIds: string[]): Promise<LiveView["workers"]> {
	const transcript = doc.querySelector<HTMLElement>(".transcript")!;
	const follow = doc.querySelector<HTMLElement>(".follow-output")!;
	const view = doc.defaultView!;
	const workers: LiveView["workers"] = workerIds.map(id => ({ id, status: undefined, reply: undefined, output: undefined, toolOutput: undefined }));
	const following = follow.ariaPressed === "true";
	if (following) follow.click();
	try {
		for (let page = 0; page < 200; page++) {
			await new Promise(resolve => view.requestAnimationFrame(() => view.requestAnimationFrame(resolve)));
			for (const worker of workers) {
				const owner = `[data-agent-id=${JSON.stringify(worker.id)}]`;
				worker.status ??= transcript.querySelector<HTMLElement>(`.subagent${owner}:not([hidden])`)?.dataset.status;
				worker.reply ??= transcript.querySelector(`.sa-entry.msg.assistant${owner}:not([hidden], .hidden) h3`)?.textContent;
				worker.output ??= transcript.querySelector(`.task-output-card${owner}:not([hidden]) .sa-entry-content`)?.textContent?.trim();
				const tool = transcript.querySelector<HTMLDetailsElement>(`.sa-entry${owner} .tool-bash[data-status=done]`);
				if (tool && worker.toolOutput === undefined) {
					const wasOpen = tool.open;
					if (!wasOpen) {
						tool.open = true;
						await new Promise(resolve => view.requestAnimationFrame(() => view.requestAnimationFrame(resolve)));
					}
					worker.toolOutput = tool.querySelector(".out")?.textContent?.trim();
					tool.open = wasOpen;
				}
			}
			if (workers.every(worker => worker.status && worker.reply && worker.output && worker.toolOutput) || transcript.scrollTop <= 0) break;
			transcript.scrollTop -= transcript.clientHeight;
		}
	} finally {
		if (following && follow.ariaPressed === "false") follow.click();
	}
	return workers;
}

async function attach(fixture: Fixture, title: string, devtools: DevTools) {
	const started = performance.now();
	const hostReady = waitFor(`idle benchmark host ${fixture.id}`, () => {
		const meta = readMeta(fixture.id);
		if (!meta || !meta.pid) return undefined;
		if (meta.status === "stopped") throw new Error(`Benchmark host failed to resume: ${meta.exitReason}`);
		if (meta.status !== "idle" || meta.permissionState?.status !== "ready" || !meta.ompPid) return undefined;
		return { meta, observedMs: performance.now() - started };
	});
	const [, host] = await Promise.all([vscode.commands.executeCommand("ompPilot.resumeSession", fixture.id), hostReady]);
	const chat = await waitFor(`visible benchmark chat ${fixture.id}`, () => devtools.findChat(title));
	// Cold replay yields between deterministic work slices. This is a harness deadline, not a latency target.
	const current = await waitFor(`replayed benchmark transcript ${fixture.id}`, () => chat.evaluate<ColdView>(`
		const view = doc.defaultView;
		const transcript = doc.querySelector('.transcript');
		const textarea = doc.querySelector('vscode-textarea.input')?.shadowRoot?.querySelector('textarea');
		const measure = view.performance.getEntriesByName('omp-pilot:webview:init').at(-1);
		if (!measure || !doc.querySelector('.banner.hidden') || !transcript?.checkVisibility() || !textarea) {
			throw new Error(JSON.stringify({ replayMeasured: !!measure, banner: doc.querySelector('.banner')?.textContent,
				transcriptVisible: transcript?.checkVisibility(), composerMounted: !!textarea }));
		}
		const rows = transcript.querySelectorAll(':scope > .msg.user, :scope > .msg.assistant');
		const start = doc.querySelector('.header [aria-label="Jump to start"]');
		return { mountedRows: rows.length, hasEarlierPage: !!transcript.querySelector('.earlier-btn'),
			canJumpToStart: !!start?.checkVisibility() && !start.disabled, tail: rows[rows.length - 1]?.textContent ?? null, replayMs: measure.duration };
	`), 180_000);
	const coldMs = performance.now() - started;
	const panelInitMs = performance.getEntriesByName("omp-pilot:panel:init").at(-1)?.duration ?? null;
	return { host, chat, current, coldMs, panelInitMs, webviewHeap: await chat.heap() };
}

async function verifySource(fixture: Fixture, ompPid: number) {
	const log = createInterface({ input: createReadStream(env("FAKE_OMP_LOG")), crlfDelay: Infinity });
	let argv: string[] | undefined;
	let production: { toolRevisions: number; assistantRevisions: number; toolMs: number; totalMs: number } | undefined;
	for await (const line of log) {
		const value = JSON.parse(line);
		if (value.pid !== ompPid) continue;
		if (value.kind === "argv") argv = value.argv;
		if (value.kind === "history-benchmark-stream") {
			const { toolRevisions, assistantRevisions, toolMs, totalMs } = value;
			production = { toolRevisions, assistantRevisions, toolMs, totalMs };
		}
	}
	assert.ok(argv && argv.includes("--resume"), "fake OMP was not launched to resume a transcript");
	assert.equal(argv[argv.indexOf("--resume") + 1], fixture.file, "fake OMP did not open the benchmark fixture path");
	assert.ok(production, "fake OMP did not finish the live producer");
	assert.equal(production.toolRevisions, revisions);
	assert.equal(production.assistantRevisions, revisions);
	const appended = createInterface({ input: createReadStream(fixture.file, { start: fixture.bytes }), crlfDelay: Infinity });
	let terminalText: string | undefined;
	for await (const line of appended) {
		const entry = JSON.parse(line);
		if (entry.type === "message" && entry.message?.role === "assistant") terminalText = entry.message.content[0]?.text;
	}
	assert.ok(terminalText?.includes(`### Benchmark revision ${revisions}\n`), "live response was not appended to the same persisted fixture");
	return production;
}

describe("OMP Pilot history benchmark", () => {
	it("compares cold attach and changed live output with and without persisted history", async function () {
		this.timeout(270_000);
		const fixtures = writeHistoryFixtures({ fakeSessions: env("FAKE_OMP_SESSIONS"), workspace: env("OMP_E2E_WORKSPACE"), ompHome: env("OMP_PILOT_HOME") }, Number(env("OMP_E2E_BENCHMARK_ROWS")));
		await vscode.commands.executeCommand("ompPilot.refresh");
		const report = path.join(path.dirname(env("OMP_E2E_RESULT")), "history-benchmark.jsonl");
		assert.equal(fixtures.length, 2, "expected one empty and one persisted benchmark fixture");
		assert.equal(fixtures[0].rows, 0);
		assert.ok(fixtures[1].rows > 0);
		for (const fixture of fixtures) {
			await joinEditorGroups();
			const seeded = readMeta(fixture.id);
			assert.ok(seeded);
			assert.equal(seeded.status, "stopped");
			assert.equal(seeded.ompSessionFile, fixture.file);
			assert.equal((await stat(fixture.file)).size, fixture.bytes);
			console.log(`History benchmark: resuming ${fixture.rows} rows from ${fixture.file}`);
			const devtools = await DevTools.connect();
			const existingTabs = new Set(vscode.window.tabGroups.all.flatMap(group => group.tabs));
			let chat: ChatProbe | undefined;
			let competing: ChatProbe | undefined;
			try {
				if (fixture.rows) {
					const decoy = readMeta(fixtures[0].id);
					assert.ok(decoy && decoy.title !== seeded.title, "benchmark fixtures need distinct chat titles");
					// Put the decoy in the existing group so the resumed fixture opens in a visible split.
					const config = vscode.workspace.getConfiguration("ompPilot");
					const location = config.inspect<string>("panelLocation")?.workspaceValue;
					await config.update("panelLocation", "active", vscode.ConfigurationTarget.Workspace);
					try {
						await vscode.commands.executeCommand("ompPilot.openInEditor", decoy.id);
					} finally {
						await config.update("panelLocation", location, vscode.ConfigurationTarget.Workspace);
					}
					competing = await waitFor(`visible competing chat ${decoy.id}`, () => devtools.findChat(decoy.title));
					// Catch first-visible selection before the target exists, regardless of CDP target order.
					const premature = await devtools.findChat(seeded.title);
					if (premature) {
						await premature.detach();
						assert.fail("The visible competing chat matched the not-yet-resumed fixture");
					}
				}
				const extensionHostBefore = { pid: process.pid, ...process.memoryUsage() };
				const { result: cold, ...coldMemory } = await sampleMemory(fixture.id, () => attach(fixture, seeded.title, devtools));
				chat = cold.chat;
				assert.equal(cold.host.meta.ompSessionFile, fixture.file, "Pilot did not resume the persisted fixture");
				assert.equal(cold.host.meta.ompSessionId, fixture.ompSessionId);
				assert.ok(cold.host.meta.ompPid);
				assert.ok(cold.current.mountedRows <= Math.min(fixture.rows, 100), "cold attach mounted more than a page of persisted messages");
				if (fixture.rows) assert.ok(cold.current.canJumpToStart, "cold attach did not expose direct transcript navigation");
				// A short earlier gap can be filled automatically by the time DevTools samples a usable tail.
				if (fixture.rows <= 100 || fixture.rows > 800) {
					assert.equal(cold.current.hasEarlierPage, fixture.rows > 800, "cold attach exposed the wrong fallback for the retained gap");
				}
				console.log(`History benchmark: ${fixture.rows} persisted rows, ${cold.current.mountedRows} mounted; starting changed live output`);
				if (fixture.rows) assert.ok(cold.current.tail?.includes(`Persisted benchmark row ${fixture.rows}.`), "newest persisted row missing from the mounted transcript tail");
				if (competing) assert.ok(await competing.isVisible(), "keep the competing chat visible beside the resumed fixture");

				const liveChat = chat;
				// The live measurement starts in follow mode, not from a paused history viewport.
				assert.equal(await liveChat.evaluate<boolean>(`
					const follow = doc.querySelector('.follow-output');
					if (!follow?.checkVisibility()) return false;
					if (follow.getAttribute('aria-pressed') === 'false') follow.click();
					return follow.getAttribute('aria-pressed') === 'true';
				`), true, "benchmark chat must follow live output");
				const { result: live, ...liveMemory } = await sampleMemory(fixture.id, async () => {
					assert.equal(await liveChat.evaluate<boolean>(`return (${observeLive.toString()})(doc, ${JSON.stringify(toolCommand)});`), true);
					await liveChat.sendPrompt(prompt);
					const evidence = await waitFor(`terminal benchmark DOM for ${fixture.id}`, () =>
						liveChat.evaluate<Omit<LiveView, "workers">>("return doc.defaultView.__pilotHistoryBenchmark?.result;")).catch(async error => {
						throw new Error(`${String(error)}; probe=${JSON.stringify(await liveChat.evaluate("return doc.defaultView.__pilotHistoryBenchmark?.state;"))}`);
					});
					await waitFor(`settled benchmark host ${fixture.id}`, () => readMeta(fixture.id)?.status === "idle");
					return { ...evidence, webviewHeap: await liveChat.heap() };
				});
				const production = await verifySource(fixture, cold.host.meta.ompPid);
				assert.deepEqual(live.headings, Array.from({ length: revisions }, (_, index) => `Benchmark revision ${index + 1}`));
				assert.equal(live.toolStatus, "done");
				assert.equal(live.toolResult, Array.from({ length: revisions }, (_, index) => `benchmark.log:${index + 1}: checked segment ${index + 1}\n`).join(""));
				assert.ok(live.assistantIngress > 0, "no changed assistant updates reached the webview");
				assert.ok(live.toolIngress > 0, "no changed tool updates reached the webview");
				const workers = await liveChat.evaluate<LiveView["workers"]>(`return (${readWorkerRows.toString()})(doc, ${JSON.stringify(workerIds)});`);
				assert.deepEqual(workers, workerIds.map(id => ({ id, status: "completed", reply: `${id} revision 4`, output: `${id} finished`,
					toolOutput: Array.from({ length: 4 }, (_, index) => `${id}: verified segment ${index + 1}`).join("\n") })));
				assert.equal(live.hidden, false, "compare visible chat panels");
				assert.equal(live.resets, 0, "measurement must stay on the original attached transcript");
				const { headings: _headings, toolResult: _toolResult, ...liveDiagnostics } = live;
				await appendFile(report, `${JSON.stringify({
					fixture, workload: { revisionsEach: revisions, targetCadenceMs: paceMs, subagents },
					cold: { toHostIdleObservedMs: cold.host.observedMs, toUsableTailObservedMs: cold.coldMs, panelInitMs: cold.panelInitMs,
						webviewReplayMs: cold.current.replayMs, mountedRows: cold.current.mountedRows, hasEarlierPage: cold.current.hasEarlierPage,
						memory: { extensionHostBefore, ...coldMemory, webviewHeap: cold.webviewHeap } },
					live: { ...liveDiagnostics, completedSubagents: workers.length, production, processMemory: liveMemory },
					measurementNotes: "Timing is diagnostic; first assistant is observed in a DOM mutation callback, and rAF is a paint opportunity, not compositor presentation. RSS maxima are sampled (~100 ms); child/host RSS uses ps when available. Webview heap is a point sample of a V8 isolate, not attributable renderer RSS. The OMP process is fake-omp; the second case shares the warmed editor/extension host and runs beside the stopped first case. Fixture files were just written.",
				})}\n`);
			} finally {
				if (chat) {
					await chat.evaluate("doc.defaultView.__pilotHistoryBenchmark?.dispose();").catch(() => undefined);
					await chat.detach().catch(() => undefined);
				}
				await competing?.detach().catch(() => undefined);
				devtools.close();
				const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(candidate =>
					!existingTabs.has(candidate) && candidate.input instanceof vscode.TabInputWebview && candidate.input.viewType.endsWith("ompPilot.chat"));
				if (tabs.length) await vscode.window.tabGroups.close(tabs);
				const meta = readMeta(fixture.id);
				if (meta?.pid && meta.status !== "stopped") {
					try { process.kill(meta.pid, "SIGTERM"); }
					catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
				}
				if (meta?.pid) await waitFor(`stopped benchmark processes for ${fixture.id}`, () => !pidAlive(meta.pid) && !pidAlive(meta.ompPid));
			}
		}
	});
});
