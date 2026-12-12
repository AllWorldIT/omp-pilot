// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { appendFile, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import * as vscode from "vscode";
import type { OmpFrame, SessionMeta } from "../../../src/shared/protocol";
import { type ChatProbe, DevTools } from "./history-probe";
import { HostClient, env, hostPids, joinEditorGroups, pidAlive, readMeta, runCleanups, sessionIds, stopFixtureSession, waitFor } from "./util";
import { Workbench } from "./workbench";

const maxLiveLatencyMs = 250;

interface Progress {
	active: number;
	received: number;
	counts: number[];
	applied: number;
	appliedCounts: number[];
	orderError?: string;
	peakMountedRows: number;
	peakPendingRows: number;
	settled: boolean;
	milestoneTimesMs: (number | null)[];
}

interface ObservedInput extends Progress {
	sequence: number;
	value: string;
	focused: boolean;
	inputAt: number;
	paintAt: number;
}

interface InputSample extends ObservedInput {
	latencyMs: number;
	beforeInputMs: number;
	dispatchMs: number;
	paintMs: number;
	afterPaintMs: number;
}

type SlowSample = Pick<InputSample, "latencyMs" | "beforeInputMs" | "dispatchMs" | "paintMs" | "afterPaintMs" | "received" | "applied" | "sequence">;

function installProbe(doc: Document, ids: string[], milestoneCounts: number[]): boolean {
	const view = doc.defaultView!;
	const input = doc.querySelector("vscode-textarea.input");
	const textarea = input?.shadowRoot?.querySelector("textarea");
	const transcript = doc.querySelector(".transcript");
	if (!input || !textarea || !transcript || doc.hidden) return false;
	const counts = new Map(ids.map(id => [id, 0]));
	const active = new Set<string>();
	let received = 0;
	let applied = 0;
	let orderError: string | undefined;
	const appliedCounts = ids.map(() => 0);
	const rowPrefix = new Map(ids.map((id, index) => [`child:${id.length}:${id}:0:message:assistant:composer-`, index]));
	let peakMountedRows = 0;
	let peakPendingRows = 0;
	const recordMounts = () => {
		peakMountedRows = Math.max(peakMountedRows, transcript.querySelectorAll(":scope > [data-row-key]").length);
	};
	new MutationObserver(recordMounts).observe(transcript, { childList: true });
	let settled = false;
	let startedAt: number | undefined;
	let nextMilestone = 0;
	const milestoneTimesMs = milestoneCounts.map((): number | null => null);
	let sequence = 0;
	let sample = Promise.withResolvers<ObservedInput>();
	let lastInput: Promise<ObservedInput> | undefined;
	const progress = (): Progress => ({ active: active.size, received, counts: [...counts.values()], applied, appliedCounts: appliedCounts.slice(),
		orderError, peakMountedRows, peakPendingRows, settled, milestoneTimesMs: milestoneTimesMs.slice() });
	Object.assign(view, { __pilotTranscriptRowApplied: (key: string) => {
		const suffix = key.lastIndexOf("-") + 1;
		if (!suffix) return;
		const owner = rowPrefix.get(key.slice(0, suffix));
		if (owner === undefined) return;
		const round = Number(key.slice(suffix));
		if (owner !== applied % ids.length || round !== Math.floor(applied / ids.length) + 1) {
			orderError ??= `Unexpected row ${key} at applied position ${applied + 1}`;
		}
		appliedCounts[owner]++;
		applied++;
		if (applied === milestoneCounts[nextMilestone] && startedAt !== undefined) {
			milestoneTimesMs[nextMilestone++] = view.performance.now() - startedAt;
		}
	} });
	const onMessage = ({ data }: MessageEvent) => {
		const events = data?.type === "events" ? data.events : data?.type === "event" ? [data.ev] : [];
		for (const event of events) {
			if (event.type === "agent_start") startedAt ??= view.performance.now();
			if (event.type === "session_settled") settled = true;
			const id = event.payload?.id;
			const count = counts.get(id);
			if (count === undefined) continue;
			if (event.type === "subagent_lifecycle") {
				if (event.payload.status === "started") active.add(id);
				if (event.payload.status === "completed") active.delete(id);
			} else if (event.type === "subagent_event" && event.payload.event?.type === "message_end") {
				counts.set(id, count + 1);
				received++;
			}
		}
		peakPendingRows = Math.max(peakPendingRows, received - applied);
	};
	const onInput = (event: Event) => {
		if (!event.isTrusted) return;
		const inputAt = view.performance.timeOrigin + view.performance.now();
		sequence++;
		const delivery = progress();
		// The nested rAF leaves one frame to paint after the textarea changed.
		const { promise, resolve } = sample;
		lastInput = promise;
		sample = Promise.withResolvers<ObservedInput>();
		view.requestAnimationFrame(() => view.requestAnimationFrame(() => resolve({
			...delivery, sequence, value: textarea.value,
			inputAt, paintAt: view.performance.timeOrigin + view.performance.now(),
			focused: !doc.hidden && doc.hasFocus() && doc.activeElement === input && input.shadowRoot?.activeElement === textarea,
		})));
	};
	textarea.addEventListener("input", onInput);
	view.addEventListener("message", onMessage, true);
	Object.assign(view, { __pilotComposerBenchmark: { nextInput: (expected: number) => expected <= sequence ? lastInput : sample.promise, progress } });
	return true;
}

async function typeSample(devtools: DevTools, chat: ChatProbe, sequence: number, value: string, timeoutMs = 2_000): Promise<InputSample> {
	const start = performance.now();
	const { promise: unresponsive, reject } = Promise.withResolvers<never>();
	// A real deadline detects a window that stops acknowledging native input.
	const timeout = setTimeout(() => reject(new Error(`Composer sample ${sequence} did not acknowledge input within ${Math.ceil(timeoutMs)} ms`)), timeoutMs);
	try {
		// Subscribe before dispatch so a second renderer command cannot get stuck
		// behind unrelated work after the two-frame paint acknowledgement.
		const acknowledgement = chat.evaluate<ObservedInput>(`return doc.defaultView.__pilotComposerBenchmark.nextInput(${sequence});`);
		const dispatch = async (): Promise<number> => {
			if (value) await devtools.request("Input.insertText", { text: value });
			else {
				for (const type of ["rawKeyDown", "keyUp"]) {
					await devtools.request("Input.dispatchKeyEvent", { type, key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
				}
			}
			return performance.now();
		};
		return await Promise.race([unresponsive, (async () => {
			const [observed, dispatched] = await Promise.all([acknowledgement, dispatch()]);
			const end = performance.now();
			assert.ok(observed, `No trusted input for sample ${sequence}`);
			assert.equal(observed.sequence, sequence, "each native input must change the real textarea once");
			assert.equal(observed.value, value);
			assert.ok(observed.focused, "the composer must stay visible and focused during typing");
			return { ...observed, latencyMs: end - start, dispatchMs: dispatched - start,
				beforeInputMs: observed.inputAt - (performance.timeOrigin + start), paintMs: observed.paintAt - observed.inputAt,
				afterPaintMs: performance.timeOrigin + end - observed.paintAt };
		})()]);
	} finally {
		clearTimeout(timeout);
	}
}

function summarize(samples: number[]) {
	const sorted = samples.slice().sort((a, b) => a - b);
	return { samples: sorted.length, p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1] ?? null, maxMs: sorted.at(-1) ?? null };
}

function activeFixtureTab(title: string): Promise<vscode.Tab> {
	return waitFor(`active fixture chat tab: ${title}`, () => {
		const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
		return tab?.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith("ompPilot.chat") && tab.label === title ? tab : undefined;
	});
}

async function focusFixtureComposer(panel: ChatProbe, title: string): Promise<void> {
	await waitFor(`visible and focused fixture composer: ${title}`, () => panel.evaluate<boolean>(`
		const input = doc.querySelector('vscode-textarea.input');
		const textarea = input?.shadowRoot?.querySelector('textarea');
		if (doc.hidden || !textarea?.checkVisibility() || textarea.disabled || textarea.value !== '') return false;
		const view = doc.defaultView;
		// Local visibility does not account for clipping by the enclosing editor group.
		const viewport = view.__pilotComposerViewport ??= { ratio: 0 };
		if (viewport.target !== textarea) {
			viewport.observer?.disconnect();
			viewport.target = textarea;
			viewport.ratio = 0;
			viewport.observer = new view.IntersectionObserver(([entry]) => {
				viewport.ratio = entry.intersectionRatio;
			}, { threshold: 0.5 });
			viewport.observer.observe(textarea);
		}
		if (viewport.ratio < 0.5) return false;
		textarea.focus();
		if (!doc.hasFocus() || doc.activeElement !== input || input.shadowRoot.activeElement !== textarea) return false;
		viewport.observer.disconnect();
		delete view.__pilotComposerViewport;
		return true;
	`));
}

async function readAppliedRows(panel: ChatProbe, selector: string): Promise<{ ids: string[]; peak: number }> {
	const projection = await panel.evaluate<{ ids: string[]; peak: number }>(`
		const transcript = doc.querySelector('.transcript');
		const follow = doc.querySelector('.follow-output');
		const view = doc.defaultView;
		const paint = () => new Promise(resolve => view.requestAnimationFrame(() => view.requestAnimationFrame(resolve)));
		if (follow.ariaPressed === 'true') follow.click();
		const ids = new Set();
		let peak = 0;
		transcript.scrollTop = 0;
		for (let i = 0; i < 600; i++) {
			await paint();
			peak = Math.max(peak, transcript.querySelectorAll(':scope > [data-row-key]').length);
			for (const row of transcript.querySelectorAll(${JSON.stringify(selector)})) ids.add(row.dataset.entryId);
			if (transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop <= 2) break;
			transcript.scrollTop += transcript.clientHeight;
		}
		follow.click();
		return { ids: [...ids], peak };
	`);
	assert.ok(projection, "Transcript window traversal did not run");
	assert.ok(projection.peak <= 164, `Mounted ${projection.peak} rows while traversing history`);
	return projection;
}

async function verifyHistoryNavigation(panel: ChatProbe, draft: string, result: { history?: boolean; find?: boolean; follow?: boolean; draftAndFocus?: boolean }): Promise<void> {
	const early = '.sa-entry[data-agent-id^="ComposerLoad-"][data-entry-id="message:assistant:composer-1"]';
	const first = `${early}[data-agent-id="ComposerLoad-1"]:not(.transcript-pinned)`;
	await waitFor("Follow is at the live tail before opening history", () => panel.evaluate<boolean>(`
		const transcript = doc.querySelector('.transcript');
		return doc.querySelector('.follow-output').ariaPressed === 'true' && transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop <= 1;
	`));
	assert.ok(await panel.evaluate<boolean>(`
		const transcript = doc.querySelector('.transcript');
		const before = transcript.scrollTop;
		const handled = !transcript.dispatchEvent(new doc.defaultView.KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
		return handled && transcript.scrollTop < before && doc.querySelector('.follow-output').ariaPressed === 'false';
	`), "Home must scroll from the live tail to the start of loaded history");
	// Home mounts the first viewport, not all rows after it. The task start cards can fill that viewport.
	await waitFor("first retained finding visible in history", () => panel.evaluate<boolean>(`
		const transcript = doc.querySelector('.transcript');
		const view = doc.defaultView;
		const { promise, resolve } = Promise.withResolvers();
		view.requestAnimationFrame(() => view.requestAnimationFrame(resolve));
		await promise;
		const row = transcript.querySelector(${JSON.stringify(first)});
		const bounds = row?.getBoundingClientRect();
		const top = transcript.getBoundingClientRect().top + transcript.clientTop;
		if (bounds && bounds.bottom > top && bounds.top < top + transcript.clientHeight &&
			row.textContent.includes('Checked ComposerLoad-1 segment 1.')) return true;
		transcript.scrollTop += Math.max(1, Math.floor(transcript.clientHeight / 2));
		return false;
	`));
	result.history = true;
	assert.ok(await panel.evaluate<boolean>(`
		const transcript = doc.querySelector('.transcript');
		const before = transcript.scrollTop;
		const handled = !transcript.dispatchEvent(new doc.defaultView.KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
		if (!handled || transcript.scrollTop <= before || doc.querySelector(${JSON.stringify(early)})) return false;
		doc.dispatchEvent(new doc.defaultView.KeyboardEvent('keydown', {key: 'f', ctrlKey: true, bubbles: true, cancelable: true}));
		return true;
	`));
	await waitFor("conversation Find input is focused", () => panel.evaluate<boolean>(`
		const search = doc.querySelector('.find-input');
		return doc.activeElement === search && !!search.shadowRoot?.querySelector('input:focus');
	`));
	assert.ok(await panel.evaluate<boolean>(`
		const input = doc.querySelector('.find-input').shadowRoot.querySelector('input');
		input.value = 'segment 1.';
		input.dispatchEvent(new doc.defaultView.Event('input', { bubbles: true, composed: true }));
		return doc.querySelector('.find-input').value === 'segment 1.';
	`), "Find must receive the new query after opening, even if it prefilled selected text");
	let findState: unknown;
	await waitFor("Find remounts and marks a first-round finding", async () => {
		const state = await panel.evaluate<{ match: boolean; status: string; row?: string }>(`
			const row = doc.querySelector('mark.current')?.closest('[data-row-key]');
			return { match: row?.matches(${JSON.stringify(early)}) === true, status: doc.querySelector('.find-status').textContent, row: row?.dataset.rowKey };
		`);
		findState = state;
		return state?.match;
	}, 45_000).catch(error => { throw new Error(`${error.message}; Find: ${JSON.stringify(findState)}`, { cause: error }); });
	result.find = true;
	assert.ok(await panel.evaluate<boolean>(`
		doc.querySelector('.find-bar [aria-label="Close find"]').click();
		const follow = doc.querySelector('.follow-output');
		if (follow.ariaPressed === 'false') follow.click();
		return true;
	`));
	await waitFor("Follow returns to the live tail", () => panel.evaluate<boolean>(`
		const transcript = doc.querySelector('.transcript');
		return doc.querySelector('.follow-output').ariaPressed === 'true' && transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop <= 1;
	`));
	result.follow = true;
	await waitFor("history navigation preserves the draft and restores composer focus", () => panel.evaluate<boolean>(`
		const input = doc.querySelector('vscode-textarea.input');
		const textarea = input.shadowRoot.querySelector('textarea');
		return doc.activeElement === input && textarea.matches(':focus') && textarea.value === ${JSON.stringify(draft)};
	`));
	result.draftAndFocus = true;
}

async function startBenchmarkSession(what: string): Promise<string> {
	const previous = new Set(sessionIds());
	try {
		await vscode.commands.executeCommand("ompPilot.newSession", env("OMP_E2E_WORKSPACE"));
		return await waitFor(what, () => sessionIds().find(id => !previous.has(id)));
	} catch (error) {
		try {
			await runCleanups(sessionIds().filter(id => !previous.has(id)).map(id => async () => {
				await stopFixtureSession(id);
				await waitFor(`incomplete benchmark host ${id} exited`, () => hostPids(id).length === 0);
			}));
		} catch (cleanupError) {
			throw new AggregateError([error, cleanupError], `Launch and cleanup failed: ${what}`);
		}
		throw error;
	}
}

describe("OMP Pilot composer benchmark", function () {
	this.bail(false);
	this.timeout(270_000);
	it("keeps typing responsive with 1 agent streaming 1,000 messages", () => checkComposerLatency(1, 1_000));
	it("keeps typing responsive with 10 agents streaming 240 messages each", () => checkComposerLatency(10, 240));
	it("keeps typing responsive with 10 agents streaming 12,000 messages each", () => checkComposerLatency(10, 12_000));
	it("keeps typing responsive with 10 agents streaming 10,000 messages each", () => checkComposerLatency(10, 10_000));

	it("logs periodic scale samples for mixed tool and subagent progress", async function () {
		this.timeout(80_000);
		const prefix = "scale-fixture-";
		const worker = `${prefix}worker`;
		const channelLog = env("OMP_E2E_PILOT_LOG");
		await joinEditorGroups();
		const session = await startBenchmarkSession("new scale diagnostics session");
		const title = `Scale diagnostics (${session})`;
		let meta: SessionMeta;
		let client: HostClient;
		try {
			meta = await waitFor("ready scale diagnostics host", () => {
				const current = readMeta(session);
				return current?.status === "idle" && current.permissionState?.status === "ready" ? current : undefined;
			});
			({ client } = await HostClient.connect(meta.socket, "e2e-scale-diagnostics"));
		} catch (error) {
			try {
				await stopFixtureSession(session);
				await waitFor("incomplete scale diagnostics host exited", () => hostPids(session).length === 0);
			} catch (cleanupError) {
				throw new AggregateError([error, cleanupError], "Scale diagnostics setup and cleanup failed");
			}
			throw error;
		}
		const scaleTag = `[scale] [${session}] `;
		type Sample = Record<"extension" | "host" | "webview", Record<string, number> | null>;
		const samples = () => readFileSync(channelLog, "utf8").split(/\r?\n/).flatMap(line => {
			const index = line.indexOf(scaleTag);
			if (index < 0 || !line.endsWith("}")) return [];
			const body = line.slice(index + scaleTag.length);
			assert.ok(!body.includes(prefix), "Scale Output must not disclose fixture event payloads");
			const sample = JSON.parse(body) as Sample;
			assert.deepEqual(Object.keys(sample).sort(), ["extension", "host", "webview"]);
			for (const surface of Object.values(sample)) {
				if (surface === null) continue;
				assert.ok(typeof surface === "object" && !Array.isArray(surface), body);
				assert.ok(Object.values(surface).every(value => typeof value === "number" && Number.isFinite(value) && value >= 0), body);
				if (surface !== sample.extension || surface.chatSurfaces > 0) assert.ok(Number.isSafeInteger(surface.generation), body);
			}
			return [sample];
		});
		const nextSample = (after: number, what: string, accept?: (sample: Record<keyof Sample, Record<string, number>>) => boolean) =>
			waitFor(what, () => {
				for (const [index, { extension, host, webview }] of samples().entries()) {
					if (index < after || !extension || !host || !webview) continue;
					const sample = { extension, host, webview };
					if (!accept || accept(sample)) return { index, ...sample };
				}
			}, 16_000);
		const queues = ({ extension, webview }: Sample) => [extension?.outboxDepth, extension?.inFlightBatches, webview?.queueDepth];
		const tool = (owner: "root" | "child", wave: number): OmpFrame[] => {
			const identity = { toolCallId: `${prefix}${owner}`, toolName: "bash" };
			const result = { content: [{ type: "text", text: `${prefix}${owner}-output-${wave}` }], details: {
				async: { jobId: `${prefix}${owner}-job`, state: wave === 4 ? "completed" : "running" }, diagnostic: `${prefix}${owner}-diagnostic-${wave}`,
			} };
			return wave === 0 ? [{ ...identity, type: "tool_execution_start", args: { command: "printf fixture" } }, { ...identity, type: "tool_execution_end", result }]
				: [{ ...identity, type: "tool_execution_update", partialResult: result }];
		};
		const emit = (wave: number) => {
			const row = (owner: "root" | "child") => {
				const text = `${prefix}${owner}-row-${wave}`;
				return { type: "message_end", messageId: text, message: { role: "assistant", content: [{ type: "text", text }] } };
			};
			client.send({ t: "rpc", cmd: { type: "test_emit", id: `${prefix}wave-${wave}`, frames: [
				...(wave === 0 ? [{ type: "agent_start" }, { type: "subagent_lifecycle", payload: { id: worker, status: "started" } }] : []),
				...tool("root", wave),
				{ type: "subagent_progress", payload: { id: worker, progress: { id: worker, status: "running", currentTool: "bash", durationMs: 1000 * wave } } },
				...[...tool("child", wave), row("child")].map(event => ({ type: "subagent_event", payload: { id: worker, event } })), row("root"),
				...(wave === 4 ? [{ type: "subagent_lifecycle", payload: { id: worker, status: "completed" } }, { type: "session_settled" }] : []),
			] } });
		};
		const nativeCommands = () => {
			const log = readFileSync(env("FAKE_OMP_LOG"), "utf8");
			return log.trimEnd().split("\n").map(line => JSON.parse(line) as { kind: string; pid: number; cmd?: OmpFrame })
				.filter(row => row.pid === meta.ompPid && row.kind === "cmd").map(row => row.cmd?.type);
		};
		let tab: vscode.Tab | undefined;
		let driver: DevTools | undefined;
		let workbench: Workbench | undefined;
		const level = async (value: "Debug" | "Info") => {
			const selection = vscode.commands.executeCommand("workbench.action.setLogLevel");
			await workbench!.pick(value);
			await selection;
		};
		const stop = () => runCleanups([
			async () => {
				if (tab) {
					assert.ok(await vscode.window.tabGroups.close(tab));
					tab = undefined;
				}
			},
			async () => {
				await stopFixtureSession(session, client);
				await waitFor("scale diagnostics host and OMP stopped", () => readMeta(session)?.status === "stopped" && !pidAlive(meta.pid) && !pidAlive(meta.ompPid));
			},
		]);
		try {
			client.send({ t: "rename", title });
			await waitFor("stable scale diagnostics title", () => readMeta(session)?.title === title);
			workbench = await Workbench.connect();
			await level("Debug");
			// Reveal the editor after the workbench log picker has taken focus.
			await vscode.commands.executeCommand("ompPilot.openSession", session);
			tab = await activeFixtureTab(title);
			const devtools = driver = await DevTools.connect();
			const panel = await waitFor("visible scale diagnostics chat", () => devtools.findChat(title));
			await waitFor("initial scale diagnostics snapshot", () => panel.evaluate<boolean>(`return !!doc.defaultView.performance.getEntriesByName('omp-pilot:webview:init').length;`));
			const baseline = await nextSample(0, "empty Debug scale sample from OMP Pilot Output");
			assert.deepEqual(queues(baseline), [0, 0, 0]);
			await focusFixtureComposer(panel, title);
			assert.ok(await panel.evaluate<boolean>(`
				const view = doc.defaultView;
				let held;
				view.__pilotHoldEventAck = (receipt, events, send) => {
					if (!events.some(event => typeof event.messageId === 'string' && event.messageId.split(':').at(-1) === '${prefix}root-row-3')) return false;
					held = { receipt, send };
					return true;
				};
				const installed = (${installProbe.toString()})(doc, [], []);
				const rows = new Set();
				view.__pilotTranscriptRowApplied = key => rows.add(key);
				view.__scaleFixture = { rows, heldReceipt: () => held?.receipt, release() {
					delete view.__pilotHoldEventAck;
					held.send();
					held = undefined;
				} };
				return installed;
			`));
			let sequence = 0;
			const typePair = async () => [
				(await typeSample(devtools, panel, ++sequence, "x")).latencyMs,
				(await typeSample(devtools, panel, ++sequence, "")).latencyMs,
			];
			const inputBaseline: Record<string, number[]> = { idle: await typePair() };
			// Type alongside naturally acknowledged updates, then hold one ack without holding renderer work.
			for (let wave = 0; wave < 3; wave++) {
				emit(wave);
				if (wave === 1 || wave === 2) {
					await sleep(40); // Align input with the normal extension batch flush.
					inputBaseline[wave === 1 ? "closed" : "open"] = await typePair();
				}
				await waitFor(`naturally delivered scale fixture wave ${wave}`, () => panel.evaluate<boolean>(`
					return [...doc.defaultView.__scaleFixture.rows].some(key => key.endsWith('${prefix}root-row-${wave}'));
				`));
				if (wave === 1) await waitFor("open prior diagnostics disclosure", () => panel.evaluate<boolean>(`
					const card = doc.querySelector('details[data-tool-call-id="${prefix}root"]');
					const diagnostics = card?.querySelector('details.prior-diagnostics');
					if (!diagnostics) return false;
					for (const details of [card, diagnostics.parentElement, diagnostics]) {
						if (!details.open) details.querySelector(':scope > summary').click();
					}
					return diagnostics.open && diagnostics.checkVisibility();
				`));
			}
			await writeFile(path.join(path.dirname(env("OMP_E2E_RESULT")), "scale-input.json"), JSON.stringify({ editor: vscode.env.appName, vscode: vscode.version, ...inputBaseline }));
			emit(3);
			const heldReceipt = await waitFor("scale fixture holds one acknowledgement after application", () =>
				panel.evaluate<number | undefined>("return doc.defaultView.__scaleFixture.heldReceipt();"));
			emit(4);
			const busy = await nextSample(baseline.index + 1, "Output scale sample with the backed-up extension", sample =>
				sample.extension.outboxDepth > 0 && sample.extension.inFlightBatches === 1);
			assert.equal(busy.webview.queueDepth, 0, "already applied work must not count toward the webview queue");
			assert.ok(Number.isSafeInteger(heldReceipt));
			assert.equal(busy.extension.pendingBatchReceipt, heldReceipt);
			assert.ok(busy.extension.pendingBatchReceivedMs >= busy.extension.pendingBatchAppliedMs && busy.extension.pendingBatchAppliedMs > 0,
				`Expected receipt and application ages in milliseconds: ${JSON.stringify(busy.extension)}`);
			for (const key of ["hostFrameParseCount", "mirrorReduceCount", "panelFlushCount", "publishIntervalMs"]) assert.ok(busy.extension[key] > 0, key);
			assert.ok(busy.host.probeRoundTripMs >= 0 && busy.webview.probeRoundTripMs >= 0);
			for (const key of ["orderedDrainCount", "composerKeyDispatchCount", "composerInputToFrameCount"]) assert.ok(busy.webview[key] > 0, key);
			for (const key of ["rootRows", "childRows", "runtimeSlots", "runtimeVisited", "childPriorOutputs", "childPriorDiagnostics"]) assert.ok(busy.host[key] > 0, `${key}: ${JSON.stringify(busy.host)}`);
			for (const key of ["loadedRows", "mountedRows", "priorOutputs", "priorDiagnostics", "diagnosticsCompared", "postToReceiveCount", "toolMergeCount", "toolMergeMs", "cardRenderCount", "cardRenderMs"]) assert.ok(busy.webview[key] > 0, `${key}: ${JSON.stringify(busy.webview)}`);
			assert.ok(busy.webview.postToReceiveMs >= 0, "wall-clock post-to-receive durations may round to zero");
			// Sum from the empty baseline so a sampling tick between receipt and application cannot skew the counts.
			let received = 0, applied = 0, applyMs = 0, acknowledged = 0;
			for (const { extension, webview } of samples().slice(baseline.index + 1, busy.index + 1)) {
				received += webview?.postToReceiveCount ?? 0;
				applied += webview?.receiveToApplyCount ?? 0;
				applyMs += webview?.receiveToApplyMs ?? 0;
				acknowledged += extension?.batchApplyToAckCount ?? 0;
			}
			assert.ok(acknowledged > 0, "earlier waves must have acknowledged naturally");
			assert.equal(applied, received, "receive-to-apply must include the held batch before it is acknowledged");
			assert.ok(applyMs > 0, "receive-to-apply duration must be available before acknowledgement");
			await panel.evaluate("doc.defaultView.__scaleFixture.release();");
			await waitFor("last root and child evidence delivered after release", () => panel.evaluate<boolean>(`
				const rows = [...doc.defaultView.__scaleFixture.rows];
				return ['root-row-4', 'child-row-4'].every(suffix => rows.some(key => key.endsWith('${prefix}' + suffix)));
			`));
			await waitFor("scale fixture host settled", () => readMeta(session)?.status === "idle");
			const drained = await nextSample(busy.index + 1, "Output scale sample after both queues drain");
			assert.deepEqual(queues(drained), [0, 0, 0]);
			assert.equal(drained.extension.pendingBatchReceipt, undefined);
			assert.ok(drained.extension.batchApplyToAckCount > 0 && drained.extension.batchApplyToAckMs >= busy.extension.pendingBatchAppliedMs,
				`Apply-to-ack time must include the observed hold: ${JSON.stringify(drained.extension)}`);
			assert.ok(drained.webview.receiveToApplyCount > 0 && drained.webview.receiveToApplyMs > 0, JSON.stringify(drained.webview));
			assert.ok(drained.webview.priorOutputs > busy.webview.priorOutputs, "both final tool updates must retain their previous output");
			assert.ok(drained.webview.priorDiagnostics > busy.webview.priorDiagnostics, "both final tool updates must retain their previous diagnostics");
			for (const surface of ["extension", "host", "webview"] as const) assert.equal(drained[surface].generation, busy[surface].generation);
			for (const [phase, { extension, webview }] of [["busy", busy], ["drained", drained]] as const) {
				console.log(`Scale fixture ${phase} (timing pairs: count, ms): ${JSON.stringify({
					outboxDepth: extension.outboxDepth, inFlightBatches: extension.inFlightBatches,
					pendingBatchReceipt: extension.pendingBatchReceipt, pendingBatchReceivedMs: extension.pendingBatchReceivedMs, pendingBatchAppliedMs: extension.pendingBatchAppliedMs,
					batchPostToReceive: [extension.batchPostToReceiveCount, extension.batchPostToReceiveMs],
					batchReceiveToApply: [extension.batchReceiveToApplyCount, extension.batchReceiveToApplyMs],
					batchApplyToAck: [extension.batchApplyToAckCount, extension.batchApplyToAckMs],
					webviewReceiveToApply: [webview.receiveToApplyCount, webview.receiveToApplyMs],
				})}`);
			}
			console.log(`Scale fixture input (ms): ${JSON.stringify(inputBaseline)}`);
			const calls = nativeCommands();
			const observedAt = performance.now();
			const idle = await nextSample(drained.index + 1, "periodic idle sample retaining the same evidence");
			assert.ok(performance.now() - observedAt >= 8_000, "idle scale samples must be periodic, not a log burst");
			assert.equal(idle.host.runtimeSlots, drained.host.runtimeSlots);
			assert.equal(idle.host.runtimeVisited, 0, "idle sampling must not walk the retained runtime log");
			assert.equal(idle.webview.diagnosticsCompared, 0, "idle sampling must not revisit tool diagnostics");
			assert.deepEqual(nativeCommands(), calls, "idle sampling must not send native OMP RPCs");
			client.send({ t: "rpc", cmd: { type: "new_session", id: `${prefix}reset` } });
			await client.next("scale diagnostics conversation reset", msg => msg.t === "reset" && msg.conversationId !== undefined);
			const reset = await nextSample(idle.index + 1, "Output scale sample for the reset generation", sample =>
				sample.host.generation !== idle.host.generation && sample.webview.generation !== idle.webview.generation);
			assert.notEqual(reset.extension.generation, idle.extension.generation);
			assert.deepEqual(queues(reset), [0, 0, 0]);
			assert.equal(reset.host.rootRows, baseline.host.rootRows, "the reset must not retain the fixture's root rows");
			for (const key of ["childRows", "runtimeSlots", "childPriorOutputs", "childPriorDiagnostics", "runtimeVisited"]) assert.equal(reset.host[key], 0, key);
			for (const key of ["priorOutputs", "priorDiagnostics", "diagnosticsCompared", "childRows"]) assert.equal(reset.webview[key], 0, key);
			await stop();
			const stoppedAt = samples().length;
			await sleep(10_600); // Keep Debug enabled for a complete interval after teardown.
			assert.equal(samples().length, stoppedAt, "disposed sessions must stop publishing scale samples");
		} finally {
			try { await stop(); }
			finally {
				client.close();
				driver?.close();
				if (workbench) {
					try { await level("Info"); }
					finally { workbench.close(); }
				}
			}
		}
	});

	it("keeps typing responsive during duration-only child progress", async () => {
		await joinEditorGroups();
		const session = await startBenchmarkSession("new duration benchmark session");
		let tab: vscode.Tab | undefined;
		let driver: DevTools | undefined;
		let source: HostClient | undefined;
		try {
			const meta = await waitFor("ready duration benchmark host", () => {
				const current = readMeta(session);
				return current?.status === "idle" && current.permissionState?.status === "ready" ? current : undefined;
			});
			const id = "DurationWorker";
			const title = `Composer duration benchmark (${session})`;
			const { client } = await HostClient.connect(meta.socket, "e2e-composer-duration");
			source = client;
			client.send({ t: "rename", title });
			await waitFor("duration benchmark title", () => readMeta(session)?.title === title);
			await vscode.commands.executeCommand("ompPilot.openSession", session);
			tab = await activeFixtureTab(title);
			const devtools = driver = await DevTools.connect();
			const panel = await waitFor("duration benchmark chat", () => devtools.findChat(title));
			await waitFor("initial duration benchmark snapshot", () => panel.evaluate<boolean>(`return !!doc.defaultView.performance.getEntriesByName('omp-pilot:webview:init').length;`));
			await focusFixtureComposer(panel, title);
			assert.ok(await panel.evaluate(`return (${installProbe.toString()})(doc, ${JSON.stringify([id])}, []);`));

			const rows = 256;
			const finding = "Compare observed source behavior with the documented contract. ".repeat(3);
			const emit = (requestId: string, frames: unknown[]) => client.send({ t: "rpc", cmd: { id: requestId, type: "test_emit", frames } });
			const progress = (durationMs: number) => ({ type: "subagent_progress", payload: { id, progress: { id, status: "running", durationMs } } });
			const output = (index: number) => ({
				type: "subagent_event", payload: { id, event: { type: "message_end", messageId: `finding-${index}`,
					message: { role: "assistant", content: [{ type: "text", text: `${index}: ${finding}` }] } } },
			});
			emit("duration-history", [{ type: "subagent_lifecycle", payload: { id, status: "started" } }, ...Array.from({ length: rows }, (_, index) => output(index)), progress(3_000)]);
			const rendered = () => readAppliedRows(panel, `.transcript > .sa-entry[data-agent-id="${id}"]`);
			const expected = Array.from({ length: rows }, (_, index) => `message:assistant:finding-${index}`);
			const waitForLatest = (index: number) => waitFor(`latest child finding ${index} at the live tail`, () => panel.evaluate<boolean>(`
				const follow = doc.querySelector('.follow-output');
				if (follow.ariaPressed === 'false') {
					follow.click();
					return false;
				}
				const transcript = doc.querySelector('.transcript');
				const row = transcript.querySelector(':scope > .sa-entry[data-agent-id="${id}"][data-entry-id="message:assistant:finding-${index}"]');
				if (!row?.checkVisibility() || transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop > 2) return false;
				const bounds = transcript.getBoundingClientRect();
				const finding = row.getBoundingClientRect();
				return finding.bottom > bounds.top && finding.top < bounds.bottom;
			`));
			type TaskState = { duration: string; status: string | null; active: boolean };
			const waitForTaskState = async (what: string, matches: (task: TaskState) => boolean) => {
				// The task header and last finding occupy different virtual viewports.
				await panel.evaluate(`
					const transcript = doc.querySelector('.transcript');
					transcript.dispatchEvent(new doc.defaultView.KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
				`);
				try {
					await waitFor(what, async () => {
						const task = await panel.evaluate<TaskState>(`
							const task = doc.querySelector('.transcript > .subagent[data-agent-id="${id}"]');
							const duration = task?.querySelector('.tool-duration');
							if (!duration?.checkVisibility()) return;
							return { duration: duration.textContent, status: task.getAttribute('data-status'),
								active: [...doc.querySelectorAll('.active-task-name')].some(row => row.textContent === '${id}') };
						`);
						return task !== undefined && matches(task);
					});
				} finally {
					await panel.evaluate(`
						const follow = doc.querySelector('.follow-output');
						if (follow.ariaPressed === 'false') follow.click();
					`);
				}
			};
			await waitForLatest(rows - 1);
			await waitForTaskState("initial child duration rendered", task => task.duration === "3s");
			assert.deepEqual((await rendered()).ids, expected);
			await focusFixtureComposer(panel, title);
			let sequence = 0;
			async function measure(name: string, frames?: (tick: number) => unknown[]): Promise<number[]> {
				const samples: number[] = [];
				const start = performance.now();
				for (let tick = 1; tick <= 6; tick++) {
					if (frames) {
						await sleep(Math.max(1, start + tick * 200 - performance.now()));
						emit(`${name}-${tick}`, frames(tick));
						// The panel batches outbound events; sample near delivery, not just when the host receives them.
						await sleep(40);
					}
					const result = await typeSample(devtools, panel, ++sequence, sequence % 2 ? "x" : "");
					samples.push(result.latencyMs);
				}
				return samples;
			}
			const idle = await measure("idle");
			const elapsedOnly = await measure("duration-tick", tick => [progress(3_000 + tick * 200)]);
			await waitForTaskState("latest child duration rendered", task => task.duration === "4s");
			assert.deepEqual((await rendered()).ids, expected, "duration updates must not append transcript rows");
			await focusFixtureComposer(panel, title);
			const withOutput = await measure("duration-output", tick => [progress(4_200 + tick * 200), output(rows + tick)]);
			await waitForLatest(rows + withOutput.length);
			await waitForTaskState("duration with new child findings rendered", task => task.duration === "5s");
			assert.deepEqual((await rendered()).ids, [...expected, ...withOutput.map((_, index) => `message:assistant:finding-${rows + index + 1}`)]);
			emit("duration-completed", [{ type: "subagent_lifecycle", payload: { id, status: "completed" } }, progress(9_000)]);
			await waitForTaskState("late progress keeps the child completed", task => task.status === "completed" && task.duration === "5s" && !task.active);
			await appendFile(path.join(path.dirname(env("OMP_E2E_RESULT")), "composer-benchmark.jsonl"), `${JSON.stringify({
				vscode: vscode.version, historyRows: rows, ticksPerSecond: 5, idle: summarize(idle), elapsedOnly: summarize(elapsedOnly), withOutput: summarize(withOutput),
			})}\n`);
			assert.ok(Math.max(...idle, ...elapsedOnly, ...withOutput) <= maxLiveLatencyMs, `Composer exceeded ${maxLiveLatencyMs} ms during duration benchmark`);
		} finally {
			await runCleanups([
				() => driver?.close(),
				async () => {
					try {
						await stopFixtureSession(session, source);
						await waitFor("duration benchmark host stopped", () => {
							const meta = readMeta(session);
							return meta?.status === "stopped" && !pidAlive(meta.pid);
						});
					} finally {
						source?.close();
					}
				},
				async () => { if (tab) assert.ok(await vscode.window.tabGroups.close(tab)); },
			]);
		}
	});

	async function checkComposerLatency(taskCount: number, messagesPerTask: number): Promise<void> {
		const taskIds = Array.from({ length: taskCount }, (_, index) => `ComposerLoad-${index + 1}`);
		const expected = messagesPerTask * taskCount;
		const milestones = [
			{ mark: "first", messages: 1 },
			{ mark: "50%", messages: Math.ceil(expected / 2) },
			{ mark: "75%", messages: Math.ceil(expected * 0.75) },
			{ mark: "total", messages: expected },
		].map(mark => ({ ...mark, appliedAtMs: null as number | null, inputLatencyMs: null as number | null,
			sampledAtMessages: null as number | null, sampledAtIngress: null as number | null, sequence: null as number | null }));
		const session = await startBenchmarkSession("new composer benchmark session");
		let devtools: DevTools | undefined;
		let tab: vscode.Tab | undefined;
		let progress: Progress | undefined;
		let firstOverBudget: SlowSample | undefined;
		let slowestInput: SlowSample | undefined;
		let peakMountedRows: number | undefined;
		const navigation: { history?: boolean; find?: boolean; follow?: boolean; draftAndFocus?: boolean; ready?: boolean; taskCompletions?: boolean } = {};
		const webviewHeap: { idle?: object; settled?: object } = {};
		const idle: number[] = [];
		const all: number[] = [];
		const live: number[] = [];
		try {
			const meta = await waitFor("idle composer benchmark host", () => {
				const current = readMeta(session);
				return current?.status === "idle" && current.permissionState?.status === "ready" ? current : undefined;
			});
			// Keep the first prompt from changing the title used to identify this panel in DevTools.
			const title = `Composer benchmark (${taskCount})`;
			const { client } = await HostClient.connect(meta.socket, "e2e-composer-title");
			try {
				client.send({ t: "rename", title });
				await waitFor("stable composer benchmark title", () => readMeta(session)?.title === title);
			} finally {
				client.close();
			}
			await vscode.commands.executeCommand("ompPilot.openSession", session);
			const driver = devtools = await DevTools.connect();
			const panel = await waitFor("visible composer benchmark chat", () => driver.findChat(title));
			tab = await waitFor("active composer benchmark tab", () => {
				const active = vscode.window.tabGroups.activeTabGroup.activeTab;
				return active?.input instanceof vscode.TabInputWebview && active.label === title ? active : undefined;
			});
			await waitFor("focused and empty composer", () => panel.evaluate<boolean>(`
				const textarea = doc.querySelector('vscode-textarea.input')?.shadowRoot?.querySelector('textarea');
				if (!textarea || textarea.disabled || textarea.value !== '') return false;
				textarea.focus();
				return doc.hasFocus() && textarea.matches(':focus');
			`));
			assert.ok(await panel.evaluate(`return (${installProbe.toString()})(doc, ${JSON.stringify(taskIds)}, ${JSON.stringify(milestones.map(mark => mark.messages))});`));
			let sequence = 0;
			while (sequence < 8) {
				sequence++;
				idle.push((await typeSample(driver, panel, sequence, sequence % 2 ? "x" : "")).latencyMs);
			}
			webviewHeap.idle = await panel.heap();
			all.push(...idle);
			const gateFile = path.join(path.dirname(env("OMP_E2E_RESULT")), `composer-gate-${session}`);
			await writeFile(gateFile, "0");
			// Launch output through the host so setup never changes the draft under measurement.
			const { client: source } = await HostClient.connect(meta.socket, "e2e-composer-source");
			try {
				const id = "composer-load";
				source.send({ t: "rpc", cmd: { id, type: "prompt", message: `benchmark-composer ${taskCount} ${messagesPerTask} ${gateFile}` } });
				const reply = await source.next("composer workload accepted", msg => msg.t === "response" && msg.res.id === id);
				assert.ok(reply.t === "response" && reply.res.success, "fake OMP must start the streaming workload");
			} finally {
				source.close();
			}
			const deadline = performance.now() + 240_000;
			let before: Progress | undefined;
			let lastDelivery = performance.now();
			let nextMilestone = 0;
			let overlap = 0;
			for (;;) {
				// Use real inter-key pacing between fixture checkpoints.
				await sleep(40);
				const sample = await typeSample(driver, panel, ++sequence, sequence % 2 ? "x" : "", Math.max(1, deadline - performance.now()));
				const { sequence: sampledSequence, value: _value, focused: _focused, inputAt: _inputAt, paintAt: _paintAt,
					latencyMs, beforeInputMs, dispatchMs, paintMs, afterPaintMs, ...delivery } = sample;
				progress = delivery;
				all.push(latencyMs);
				if (!slowestInput || latencyMs > slowestInput.latencyMs || latencyMs > maxLiveLatencyMs && !firstOverBudget) {
					const timing = { latencyMs, beforeInputMs, dispatchMs, paintMs, afterPaintMs, received: delivery.received, applied: delivery.applied, sequence: sampledSequence };
					if (!slowestInput || latencyMs > slowestInput.latencyMs) slowestInput = timing;
					if (latencyMs > maxLiveLatencyMs) firstOverBudget ??= timing;
				}
				assert.equal(delivery.orderError, undefined);
				const mark = milestones[nextMilestone];
				if (mark && delivery.applied >= mark.messages) {
					assert.equal(delivery.applied, mark.messages, `Missed exact ${mark.mark} delivery checkpoint`);
					assert.equal(delivery.received, mark.messages, "Fixture advanced before the checkpoint sample");
					mark.appliedAtMs = delivery.milestoneTimesMs[nextMilestone];
					mark.inputLatencyMs = latencyMs;
					mark.sampledAtMessages = delivery.applied;
					mark.sampledAtIngress = delivery.received;
					mark.sequence = sampledSequence;
					nextMilestone++;
					await writeFile(gateFile, String(mark.messages));
				}
				const advanced = delivery.applied > (before?.applied ?? 0);
				const overlapping = advanced && delivery.active === taskCount && delivery.applied < expected;
				if (overlapping) overlap++;
				if (overlapping || mark?.sequence === sampledSequence) live.push(latencyMs);
				if (delivery.settled) break;
				const now = performance.now();
				if (advanced || delivery.received !== before?.received) lastDelivery = now;
				assert.ok(now < deadline && now - lastDelivery < 5_000, `Timed out draining live task output: ${JSON.stringify(progress)}`);
				before = progress;
			}
			assert.deepEqual(progress.counts, taskIds.map(() => messagesPerTask));
			assert.deepEqual(progress.appliedCounts, taskIds.map(() => messagesPerTask));
			assert.equal(progress.applied, expected);
			assert.ok(progress.peakPendingRows <= 2_048, `Webview received ${progress.peakPendingRows} rows ahead of application`);
			assert.equal(progress.active, 0, "every task must report completion before the session settles");
			assert.equal(nextMilestone, milestones.length, "each delivery milestone must have a distinct input sample");
			assert.ok(milestones.every(mark => mark.appliedAtMs !== null));
			assert.ok(overlap >= 5, `Need at least five typing samples overlapping ${taskCount} advancing streams; measured ${overlap}`);
			const deliveries = await panel.evaluate<string[]>(`
				const transcript = doc.querySelector('.transcript');
				const follow = doc.querySelector('.follow-output');
				if (follow.ariaPressed === 'true') follow.click();
				const seen = new Set();
				try {
					transcript.dispatchEvent(new doc.defaultView.KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
					for (let page = 0; page < ${taskCount + 1}; page++) {
						await new Promise(resolve => doc.defaultView.requestAnimationFrame(() => doc.defaultView.requestAnimationFrame(resolve)));
						for (const output of transcript.querySelectorAll('.task-output-card[data-agent-id^="ComposerLoad-"]:not([hidden])')) {
							const id = output.dataset.agentId;
							if (output.querySelector('.sa-entry-content').textContent.trim() === id + ' finished') seen.add(id);
						}
						if (seen.size === ${taskCount} || transcript.scrollTop <= 0) break;
						transcript.scrollTop -= transcript.clientHeight;
					}
					return [...seen];
				} finally { if (follow.ariaPressed === 'false') follow.click(); }
			`);
			assert.deepEqual(new Set(deliveries), new Set(taskIds), "Each task's final delivery must remain reachable in the transcript");
			navigation.taskCompletions = true;
			await waitFor("confirmed Ready", async () => readMeta(session)?.status === "idle" && await panel.evaluate<boolean>(`return /Ready/.test(doc.querySelector('.footer').textContent);`));
			navigation.ready = true;
			webviewHeap.settled = await panel.heap();
			await verifyHistoryNavigation(panel, sequence % 2 ? "x" : "", navigation);
			peakMountedRows = (await panel.evaluate<Progress>(`return doc.defaultView.__pilotComposerBenchmark.progress();`))?.peakMountedRows;
			assert.ok(peakMountedRows !== undefined && peakMountedRows <= 164, `Mounted ${peakMountedRows} rows including history navigation`);
			assert.ok(Math.max(...all) <= maxLiveLatencyMs, `Composer exceeded ${maxLiveLatencyMs} ms: ${JSON.stringify(firstOverBudget)}`);
		} finally {
			try {
				await appendFile(path.join(path.dirname(env("OMP_E2E_RESULT")), "composer-benchmark.jsonl"), `${JSON.stringify({
					vscode: vscode.version, tasks: taskCount, messagesPerTask, progress, peakMountedRows: peakMountedRows ?? progress?.peakMountedRows, navigation, milestones, firstOverBudget, slowestInput,
					idle: summarize(idle), live: summarize(live), all: summarize(all), maxLiveLatencyMs,
					webviewHeap,
				})}\n`);
			} finally {
				await runCleanups([
					() => devtools?.close(),
					async () => {
						await stopFixtureSession(session);
						await waitFor("composer benchmark host stopped", () => {
							const meta = readMeta(session);
							return meta?.status === "stopped" && !pidAlive(meta.pid);
						});
					},
					() => tab && vscode.window.tabGroups.close(tab),
				]);
			}
		}
	}
});
