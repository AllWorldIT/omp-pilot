// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// CHROMIUM_BIN=/path/to/chromium TEST_FILTER='^event-output\.browser\.test\.ts$' npm run test:host
// Optional: OMP_EVENT_BROWSER_PROOF_DIR=/tmp/omp-event-proof retains the interactive page;
// OMP_EVENT_BROWSER_SCREENSHOT=/tmp/omp-event-proof.png also captures that page in Chromium.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import type * as Esbuild from "esbuild";
import { slimFrame, slimMessage, slimRunningTool } from "../../src/ext/slim";
import type { OmpFrame } from "../../src/shared/protocol";
import type { ReadEvidenceSettings, ToolEvidenceSettings } from "../../src/shared/webview";
import { readBrowserResult } from "../browser-result";
import { launch, type Client, type Snapshot } from "./harness";

type Data = Record<string, unknown>;
interface Proof {
	initial: Data;
	notifications: { initial: Data; quiet: Data[]; quietReconnect: Data; visible: Data[]; reconnect: Data; expected: Array<{ message: string; level: string }> };
	live: Data[];
	terminal: Data[];
	late: Data[];
	reconnect: Data;
	historyLive: Data[];
	historyTerminal: Data[];
	gapStart: Data[];
	gapEnd: Data[];
	gapReconnect: Data;
	read: {
		start: Data[]; returned: Data[]; requested: string; resolved: string; lines: string[]; original: string; notices: string[];
		summaryPath: string; summaryResolved: string; summaryText: string;
		mismatchPath: string; mismatchResolved: string; mismatchedOutput: string;
		targets: string[]; targetPath: string; mixedOutput: string;
		skill: { uri: string; path: string; original: string };
	};
	text: string;
	imageData: string;
	assistantText: string;
	thinking: string;
	args: Data;
}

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
	assert.ok(executable, "Real Chromium is required; set CHROMIUM_BIN (this proof never skips).");
	return executable;
}

/** Match panel.ts's production init projection, using actual socket snapshot fields. */
function projectSnapshot(snapshot: Snapshot): Data {
	return {
		type: "init", meta: snapshot.meta, conversationId: snapshot.conversationId,
		messages: snapshot.messages.map(message => slimMessage(message)),
		inflight: snapshot.inflight ? { messageId: snapshot.inflight.messageId, message: slimMessage(snapshot.inflight.message, true) } : null,
		runningTools: snapshot.runningTools.map(slimRunningTool), pendingUi: snapshot.pendingUi,
		presentation: snapshot.presentation, subagents: snapshot.subagents, runtimeEvents: snapshot.runtimeEvents ?? [],
		state: snapshot.state, commands: snapshot.commands, changes: snapshot.changes,
		queue: snapshot.queue ?? null, diffGeneration: 0, inlineDiffSources: [], connected: true, home: os.homedir(),
	};
}

/** Only received host events enter the browser: never the injector's input objects. */
async function emit(client: Client, phase: string, frames: OmpFrame[]): Promise<Data[]> {
	const from = client.mark();
	for (const [index, frame] of frames.entries()) {
		const response = await client.rpc({ id: `${phase}-${index}`, type: "test_emit", frames: [frame] });
		assert.equal(response.success, true, `fake OMP must accept ${phase}/${frame.type}`);
	}
	return client.msgs.slice(from).flatMap(message => {
		if (message.t !== "event") return [];
		const ev = slimFrame(message.ev);
		return ev ? [{ type: "event", ev }] : [];
	});
}

/** Runs with the bundled production message listener, renderer, CSS and VS Code post capture. */
function browserAssertions(): void {
	const proof = Reflect.get(window, "hostProof") as Proof;
	const posted = Reflect.get(window, "testPosts") as Data[];
	const errors = Reflect.get(window, "testErrors") as string[];
	const frames = Reflect.get(window, "testFrames") as Map<number, FrameRequestCallback>;
	const results: Array<{ name: string; error?: string }> = [];
	function check(value: unknown, message: string): asserts value { if (!value) throw new Error(message); }
	function equal(actual: unknown, expected: unknown, message: string): void {
		check(actual === expected, `${message}: expected ${String(expected).slice(0, 100)}, received ${String(actual).slice(0, 100)}`);
	}
	function element<T extends HTMLElement = HTMLElement>(selector: string, scope: ParentNode = document): T {
		const node = scope.querySelector<T>(selector);
		check(node, `Missing ${selector}`);
		return node;
	}
	function flush(): void {
		let count = 0;
		while (frames.size) {
			check(++count < 100, "Production renderer did not settle");
			const callbacks = [...frames.values()];
			frames.clear();
			for (const callback of callbacks) callback(0);
		}
	}
	function send(message: Data): void {
		window.dispatchEvent(new MessageEvent("message", { data: message }));
		flush();
	}
	function configureEvidence(toolEvidence?: ToolEvidenceSettings, readEvidence?: ReadEvidenceSettings): void {
		send({ type: "chatConfig", toolCardsCollapsed: true, sendWhileBusy: "steer", settingDefaults: {}, readEvidence, toolEvidence });
	}
	const allEvidence = { showCompleteArguments: true, showRawResultEvidence: true };
	function run(name: string, body: () => void): void {
		try {
			body();
			check(document.documentElement.scrollWidth <= window.innerWidth, `Received output must scroll inside panes, not widen document: ${document.documentElement.scrollWidth} > ${window.innerWidth}`);
			check(!errors.length, `Production browser errors: ${errors.join("; ")}`);
			results.push({ name });
		} catch (error) { results.push({ name, error: error instanceof Error ? error.stack : String(error) }); }
	}
	function card(id: string): HTMLDetailsElement { return element(`[data-tool-call-id="${id}"]`); }
	function launch(id: string): HTMLDetailsElement { return element(`.transcript > .subagent[data-agent-id="${id}"]`); }
	function workerToolRow(id: string): HTMLElement { return element(`.transcript > .sa-entry[data-agent-id="${id}"][data-entry-id="tool:owned-tool"]`); }
	function copied(scope: ParentNode, expected: string, title = "Copy raw output"): void {
		const from = posted.length;
		element<HTMLElement>(`vscode-button[title="${title}"]`, scope).click();
		equal(posted.length, from + 1, "Copy emits exactly one real VS Code post");
		equal(posted.at(-1)?.type, "copy", "Copy uses the production bridge");
		equal(posted.at(-1)?.text, expected, "Copy contains every received character");
	}
	function completeCard(id: string, prefix: string): void {
		const current = card(id);
		const output = element(".tool-output", current);
		equal(element("pre", output).textContent, `${prefix}${proof.text}`, `${id} complete visible text`);
		equal(element<HTMLImageElement>("img", output).getAttribute("src"), `data:image/png;base64,${proof.imageData}`, `${id} complete mixed-media bytes`);
		check(!output.querySelector("script, iframe"), "Hostile received text must not become executable HTML");
		copied(output, `${prefix}${proof.text}`);
	}
	const retained = new Map<string, { card: HTMLDetailsElement; output: HTMLElement; arguments: HTMLElement; input: HTMLDetailsElement; details: HTMLDetailsElement; top: number; left: number }>();
	function retain(id: string): void {
		const current = card(id);
		// Native prose wraps; complete arguments deliberately preserve long unwrapped lines.
		for (let ancestor: HTMLElement | null = current; ancestor; ancestor = ancestor.parentElement) {
			if (ancestor instanceof HTMLDetailsElement) ancestor.open = true;
		}
		const details = element<HTMLDetailsElement>(".tool-structured", current);
		details.open = true;
		details.dispatchEvent(new Event("toggle"));
		const output = element(".tool-output pre", current);
		const input = element<HTMLDetailsElement>(".tool-input", current);
		input.open = true;
		input.dispatchEvent(new Event("toggle"));
		const argumentsPane = element("pre", input);
		output.scrollTop = 48;
		argumentsPane.scrollLeft = 32;
		equal(output.scrollTop, 48, `${id} visible output must actually scroll vertically`);
		equal(argumentsPane.scrollLeft, 32, `${id} visible complete arguments must actually scroll horizontally`);
		retained.set(id, { card: current, output, arguments: argumentsPane, input, details, top: output.scrollTop, left: argumentsPane.scrollLeft });
	}
	function unchanged(id: string): void {
		const previous = retained.get(id);
		check(previous, `Missing retained ${id}`);
		equal(card(id), previous.card, `${id} original card identity`);
		equal(element(".tool-output pre", previous.card), previous.output, `${id} original output pane identity`);
		equal(element(".tool-input pre", previous.card), previous.arguments, `${id} original arguments pane identity`);
		check(previous.card.open && previous.details.open && previous.input.open, `${id} reader disclosures must stay open`);
		equal(previous.output.scrollTop, previous.top, `${id} vertical output scroll preserved`);
		equal(previous.arguments.scrollLeft, previous.left, `${id} horizontal arguments scroll preserved`);
	}
	run("real host socket + production slim + Chromium preserve complete root, owned subagent and device mixed output", () => {
		send(proof.initial);
		proof.live.forEach(send);
		for (const id of ["owned-tool", "device", "FailedWorker:owned-tool", "CancelledWorker:owned-tool"]) {
			const current = card(id);
			check(!current.querySelector(".tool-input:not(.hidden), .tool-structured:not(.hidden), .tool-dispatch:not(.hidden)"), `${id} optional evidence defaults to hidden on live cards`);
		}
		configureEvidence({ unknown_tool: allEvidence, eval: allEvidence });
		for (const id of ["owned-tool", "device", "FailedWorker:owned-tool", "CancelledWorker:owned-tool"]) retain(id);
		completeCard("owned-tool", "ROOT ");
		completeCard("FailedWorker:owned-tool", "FAILED ");
		completeCard("CancelledWorker:owned-tool", "CANCELLED ");
		completeCard("device", "DEVICE ");
		for (const id of ["FailedWorker", "CancelledWorker"]) {
			check(!launch(id).open, `${id} launch is closed by default`);
			const row = workerToolRow(id);
			check(row.contains(card(`${id}:owned-tool`)) && card(`${id}:owned-tool`).checkVisibility(), `${id} output is visible outside the launch disclosure`);
			equal(element(".task-name-pill", row).textContent, `Task: ${id}`, "Flat tool row retains exact ownership");
			check(!card("owned-tool").closest(".sa-entry"), "Root tool must not be attributed to a subagent");
		}
		equal(element(".tname", card("device")).textContent, "eval", "Device dispatch displays the effective native tool");
		equal(element(".args", card("device")).textContent, JSON.stringify(proof.args, null, 2), "Device arguments remain complete");
		equal(element(".tool-structured pre", card("device")).textContent, JSON.stringify({ stderr: proof.text, status: "complete" }, null, 2), "Device inner diagnostics remain complete");
		const assistant = element(".transcript > .msg.assistant .blocks");
		// Markdown adds block-separator newlines outside the paragraph, not received text.
		equal(element(":scope > .md > p", assistant).textContent, proof.assistantText, "Root assistant full message crosses the real host path");
		equal(element(".thinking .md > p", assistant).textContent, proof.thinking, "Root thinking remains complete");
		check(!document.body.textContent?.includes("REDUNDANT-DELTA-MUST-NOT-RENDER"), "Production slim removes redundant streaming deltas");
	});
	run("late diagnostics promote the same expanded failed and cancelled host-owned tool rows after reader interaction", () => {
		const failedLaunch = launch("FailedWorker");
		failedLaunch.open = true;
		const rows = [workerToolRow("FailedWorker"), workerToolRow("CancelledWorker")];
		const [failedRow, cancelledRow] = rows;
		const copyControls = rows.map(row => element('vscode-button[title="Copy raw output"]', row));
		proof.terminal.forEach(send);
		for (const id of retained.keys()) unchanged(id);
		check(failedLaunch.open && !launch("CancelledWorker").open, "Terminal statuses preserve both launch disclosure choices");
		const marker = element(".transcript > .notice.info");
		for (const row of rows) check(row.compareDocumentPosition(marker) === Node.DOCUMENT_POSITION_FOLLOWING, "Settled tool rows start before the intervening notice");
		const failedCard = card("FailedWorker:owned-tool");
		const summary = element(":scope > summary", failedCard);
		const selection = getSelection();
		check(selection, "Chromium must expose a text selection");
		try {
			summary.focus({ preventScroll: true });
			equal(document.activeElement, summary, "Fixture focuses the failed card summary");
			proof.late.forEach(send);
			check(element(".tool-structured pre", failedCard).textContent?.includes('"lateDiagnostic"'), "Focused card renders new diagnostics before it moves");
			equal(document.activeElement, summary, "Late diagnostics preserve focus on the same summary");
			check(failedRow.compareDocumentPosition(marker) === Node.DOCUMENT_POSITION_FOLLOWING, "Focus defers promotion of the failed row");
			check(marker.compareDocumentPosition(cancelledRow) === Node.DOCUMENT_POSITION_FOLLOWING, "Unfocused cancelled row promotes past the notice immediately");
			const held = document.createRange();
			held.selectNodeContents(element(".tool-output pre", failedCard));
			selection.removeAllRanges();
			selection.addRange(held);
			summary.blur();
			flush();
			check(!failedRow.contains(document.activeElement), "Only the active selection remains in the failed row");
			check(failedRow.compareDocumentPosition(marker) === Node.DOCUMENT_POSITION_FOLLOWING, "Selection still defers promotion after focus leaves");
			equal(selection.toString(), `FAILED ${proof.text}`, "Deferred promotion preserves the selected output");
		} finally {
			summary.blur();
			selection.removeAllRanges();
			document.dispatchEvent(new Event("selectionchange"));
			flush();
		}
		check(marker.compareDocumentPosition(failedRow) === Node.DOCUMENT_POSITION_FOLLOWING, "Failed row promotes past the notice once selection clears");
		for (const [id, prefix, status] of [["FailedWorker", "FAILED ", "failed"], ["CancelledWorker", "CANCELLED ", "aborted"]]) {
			const row = workerToolRow(id);
			const index = id === "FailedWorker" ? 0 : 1;
			equal(row, rows[index], `${id} promotion keeps the original flat row`);
			const current = card(`${id}:owned-tool`);
			equal(element('vscode-button[title="Copy raw output"]', current), copyControls[index], `${id} promotion keeps the original copy control`);
			equal(current.dataset.status, "error", `${id} late success-shaped result cannot erase failure`);
			completeCard(`${id}:owned-tool`, prefix);
			const diagnostics = JSON.parse(element(".tool-structured pre", current).textContent ?? "") as Data;
			equal(diagnostics.stderr, "original stderr", `${id} late diagnostics retain original stderr`);
			equal(diagnostics.lateDiagnostic, proof.text, `${id} late diagnostics retain every received character`);
			equal(element(":scope > summary .card-icon", launch(id)).title.toLowerCase(), status, `${id} terminal ownership/status is retained`);
		}
		check(failedLaunch.open && !launch("CancelledWorker").open, "Late diagnostics preserve both launch disclosure choices");
		for (const id of retained.keys()) unchanged(id);
	});
	run("actual reconnect snapshot and repeated replay retain original view identity, disclosures, scroll and complete copy", () => {
		const launches = [launch("FailedWorker"), launch("CancelledWorker")];
		const rows = [workerToolRow("FailedWorker"), workerToolRow("CancelledWorker")];
		const marker = element(".transcript > .notice.info");
		const order = rows[0].compareDocumentPosition(rows[1]);
		const count = document.querySelectorAll("[data-tool-call-id]").length;
		send({ type: "connection", connected: false });
		send(proof.reconnect);
		send(proof.reconnect);
		for (const id of retained.keys()) unchanged(id);
		equal(launch("FailedWorker"), launches[0], "Reconnect preserves failed launch DOM");
		equal(launch("CancelledWorker"), launches[1], "Reconnect preserves cancelled launch DOM");
		equal(workerToolRow("FailedWorker"), rows[0], "Reconnect preserves failed tool row");
		equal(workerToolRow("CancelledWorker"), rows[1], "Reconnect preserves cancelled tool row");
		for (const row of rows) check(marker.compareDocumentPosition(row) === Node.DOCUMENT_POSITION_FOLLOWING, "Reconnect keeps promoted output after the intervening notice");
		equal(rows[0].compareDocumentPosition(rows[1]), order, "Replay preserves the promoted rows' relative order");
		check(launches[0].open && !launches[1].open, "Reconnect respects launch disclosure choices");
		equal(document.querySelectorAll("[data-tool-call-id]").length, count, "Replay cannot duplicate owned tool cards");
		completeCard("owned-tool", "ROOT ");
		completeCard("device", "DEVICE ");
		completeCard("FailedWorker:owned-tool", "FAILED ");
		completeCard("CancelledWorker:owned-tool", "CANCELLED ");
	});
	run("fresh webview snapshot reconstructs complete root, device and terminal owned output without live events", () => {
		// A real different session clears all live views before loading only the received snapshot.
		const meta = proof.initial.meta as Data;
		send({ ...proof.initial, meta: { ...meta, id: "separate-empty-session" }, conversationId: "separate-empty-session" });
		check(!document.querySelector("[data-tool-call-id]"), "Fresh-session setup must discard all prior tool views");
		configureEvidence();
		send(proof.reconnect);
		for (const id of ["FailedWorker", "CancelledWorker"]) {
			const tool = card(`${id}:owned-tool`);
			const pill = element<HTMLElement>(":scope > summary .task-name-pill", tool);
			check(!tool.open && pill.checkVisibility(), `${id} attribution is visible on the restored collapsed card`);
			equal(pill.textContent, `Task: ${id}`, "Restored card identifies the original owner");
		}
		completeCard("owned-tool", "ROOT ");
		completeCard("device", "DEVICE ");
		for (const id of ["owned-tool", "device", "FailedWorker:owned-tool", "CancelledWorker:owned-tool"]) {
			check(!card(id).querySelector(".tool-input:not(.hidden), .tool-structured:not(.hidden), .tool-dispatch:not(.hidden)"), `${id} optional evidence also defaults to hidden on replay`);
		}
		configureEvidence({ unknown_tool: { showRawResultEvidence: true } });
		check(!card("device").querySelector(".tool-structured:not(.hidden), .tool-dispatch:not(.hidden)"), "An opt-in for the unknown tool does not affect device eval");
		for (const [id, prefix] of [["FailedWorker", "FAILED "], ["CancelledWorker", "CANCELLED "]]) {
			completeCard(`${id}:owned-tool`, prefix);
			check(workerToolRow(id).contains(card(`${id}:owned-tool`)) && !launch(id).open, "Cold snapshot restores flat ownership without opening the launch");
			const evidence = element<HTMLDetailsElement>(".tool-structured", card(`${id}:owned-tool`));
			check(!evidence.classList.contains("hidden") && !card(`${id}:owned-tool`).querySelector(".tool-input:not(.hidden)"), "Raw-only opt-in does not expose replayed arguments");
			evidence.open = true;
			evidence.dispatchEvent(new Event("toggle"));
			const diagnostic = JSON.parse(element(".tool-structured pre", card(`${id}:owned-tool`)).textContent ?? "") as Data;
			equal(diagnostic.stderr, "original stderr", "Cold snapshot restores original diagnostic");
			equal(diagnostic.lateDiagnostic, proof.text, "Cold snapshot restores complete merged late diagnostic");
			card(`${id}:owned-tool`).open = true;
		}
	});
	run("real host voice questions and important extension notices survive slimming and replay as inert complete history", () => {
		const initialMeta = proof.initial.meta as Data;
		send({ ...proof.initial, meta: { ...initialMeta, id: "history-live-bootstrap" }, conversationId: "history-live-bootstrap" });
		send(proof.initial);
		proof.historyLive.forEach(send);
		const voice = element<HTMLDetailsElement>(".pilot-voice"); voice.open = true;
		equal(voice.dataset.status, "running", "Host voice is running before terminal snapshot");
		check(element(".record-status", voice).textContent?.includes("Listening"), "Active voice history displays Listening without changing the native running status");
		equal(document.querySelectorAll(".pilot-voice .record-turn").length, 6, "Host retains more than control-bar tail");
		for (let index = 0; index < 6; index++) equal(document.querySelectorAll(".pilot-voice .record-turn pre")[index].textContent, `${index} ${proof.text}`, "Every host turn remains complete and literal");
		const turns = [...voice.querySelectorAll(".record-turn pre")];
		const question = element<HTMLDetailsElement>(".pilot-question"); question.open = true;
		equal(question.dataset.status, "pending", "Actual extension request has pending history");
		check(!question.querySelector("button, input, form, a"), "Pending transcript is not a resubmittable approval");
		const notice = element(".notice.warning");
		check(notice.textContent?.includes(proof.text), "Important extension notice retains full host text");
		const from = posted.length;
		proof.historyTerminal.forEach(send);
		equal(element(".pilot-voice"), voice, "Host voice terminal snapshot updates original node");
		equal(element(".pilot-question"), question, "Host question outcome updates original node");
		equal(voice.dataset.status, "error", "Voice failure remains visible");
		check(voice.textContent?.includes("Microphone interrupted"), "Host voice error text is visible");
		equal(question.dataset.status, "resolved", "Host accepted response becomes resolved history");
		check(question.textContent?.includes("Secret input: values and prefill are not retained.") && !element("#app").textContent?.includes("NEVER-REPLAY-TOKEN"), "Secret response never enters rendered transcript");
		check(!JSON.stringify(proof.reconnect).includes("NEVER-REPLAY-TOKEN") && !JSON.stringify(proof.historyTerminal).includes("NEVER-REPLAY-TOKEN"), "Secret response never enters host snapshots or broadcast outcomes");
		send(proof.reconnect); send(proof.reconnect);
		check(element(".pilot-voice") === voice && element(".pilot-question") === question && voice.open && question.open, "Host reconnect preserves owned disclosures");
		for (const [index, pane] of turns.entries()) equal(voice.querySelectorAll(".record-turn pre")[index], pane, "Host reconnect preserves voice turn DOM");
		equal(document.querySelectorAll(".pilot-voice").length, 1, "Voice raw replay cannot duplicate summary");
		equal(document.querySelectorAll(".pilot-question").length, 1, "Question outcome replay cannot duplicate request");
		equal(document.querySelectorAll(".notice.warning").length, 1, "Normalized notice replay has one identity");
		check(!document.querySelector(".dialog"), "Resolved host question replay cannot reopen dialog");
		check(!posted.slice(from).some(post => ["uiResponse", "prompt", "openLink", "openFile"].includes(String(post.type))), "History replay produces no host actions");
		const meta = proof.initial.meta as Data;
		send({ ...proof.initial, meta: { ...meta, id: "fresh-history-view" }, conversationId: "fresh-history-view" });
		send(proof.reconnect);
		equal(document.querySelectorAll(".pilot-voice .record-turn").length, 6, "Cold snapshot reconstructs complete voice history");
		equal(element<HTMLDetailsElement>(".pilot-question").dataset.status, "resolved", "Cold snapshot reconstructs redacted outcome");
		check(!document.querySelector(".dialog"), "Cold history restore remains inert");
	});
	run("approved event gaps preserve settled output, device identity, media revisions, BTW turns and inert provider evidence", () => {
		const meta = proof.initial.meta as Data;
		send({ ...proof.initial, meta: { ...meta, id: "gap-bootstrap" }, conversationId: "gap-bootstrap" });
		send(proof.initial);
		check(document.querySelector(".side-q")?.textContent?.includes("Fetched history answer"), "Startup native BTW history reaches production browser");
		proof.gapStart.forEach(send);
		const asyncCard = card("gap-async"); asyncCard.open = false; asyncCard.dataset.proof = "settled-async";
		const device = card("GapWorker:gap-device"); device.dataset.proof = "nested-device-first";
		equal(element(".tname", device).textContent, "eval", "Assistant-created write card adopts effective nested device identity");
		equal(element(".tool-output pre", device).textContent, "Device first output", "Normalized inner result is not renormalized");
		check(!device.querySelector(".file-link, .tool-diffs button"), "Device exposes no filesystem controls");
		const turns = document.querySelectorAll<HTMLElement>(".btw-turn");
		check([...turns].some(turn => turn.dataset.status === "running" && !turn.querySelector(".btw-answer")?.textContent), "Empty running follow-up never inherits completed answer");
		proof.gapEnd.forEach(send);
		equal(asyncCard.dataset.status, "done", "Background settlement does not reopen invocation");
		check(!asyncCard.open, "Background settlement preserves closed disclosure");
		equal(element(".tool-output pre", asyncCard).textContent, "Settled background complete output", "Settled async update retains complete output");
		check(asyncCard.textContent?.includes("completed"), "Background state is visibly completed");
		const rootDevice = card("gap-root-device");
		equal(element(".tname", rootDevice).textContent, "bash", "Root device preserves effective background identity");
		equal(rootDevice.dataset.status, "done", "Root device settlement does not reopen invocation");
		equal(element(".tool-output pre", rootDevice).textContent, "Device background settled output", "Root normalized inner async establishes background ownership");
		check(!rootDevice.querySelector(".tool-dispatch:not(.hidden)"), "Original device dispatch is not visible without an effective-tool opt-in");
		configureEvidence({ bash: { showRawResultEvidence: true } });
		const rootDispatch = element<HTMLDetailsElement>(".tool-dispatch", rootDevice); rootDispatch.open = true; rootDispatch.dispatchEvent(new Event("toggle"));
		check(!rootDispatch.classList.contains("hidden") && rootDispatch.textContent?.includes('"mode": "execute"'), "Raw opt-in for the effective bash makes original dispatch results accessible");
		check(!rootDispatch.querySelector(".outer-dispatch-arguments:not(.hidden)"), "Raw-only dispatch does not expose complete outer arguments");
		check(!asyncCard.textContent?.includes("REJECTED-WRONG-JOB") && !asyncCard.textContent?.includes("REJECTED-STALE-RUNNING"), "Rejected async updates do not mutate current output or status");
		const nestedAsync = card("GapWorker:gap-nested-async");
		equal(nestedAsync.dataset.status, "done", "Nested background lifecycle remains settled invocation");
		equal(element(".tool-output pre", nestedAsync).textContent, "Nested background settled output", "Nested async updates enrich original output");
		const earlierDiagnostic = element<HTMLDetailsElement>('.transcript > .sa-entry[data-agent-id="GapWorker"] .message-output-history .prior-diagnostics');
		earlierDiagnostic.open = true; earlierDiagnostic.dispatchEvent(new Event("toggle"));
		check(earlierDiagnostic.textContent?.includes("First warning evidence"), "Same-content message revisions retain earlier diagnostics");
		const media = card("GapWorker:gap-media"); media.dataset.proof = "distinct-media-revisions";
		equal(media.querySelectorAll(".tool-output img").length, 1, "Current A media retained once");
		const history = element<HTMLDetailsElement>(".tool-output-history", media); history.open = true;
		equal(history.querySelectorAll("img").length, 1, "Distinct B media retained once without duplicate A archive");
		check(history.textContent?.includes("Media B") && !history.textContent?.includes("Media A"), "A-B-A archive includes only distinct earlier B");
		const topic = [...document.querySelectorAll<HTMLElement>(".side-q")].find(row => row.textContent?.includes("Original complete question"))!;
		topic.dataset.proof = "btw-all-turns";
		for (const text of ["Original complete answer", "Follow-up delta answer", "Follow-up failed diagnostic"]) check(topic.textContent?.includes(text), `BTW preserves ${text}`);
		const providers = document.querySelectorAll<HTMLDetailsElement>(".server-tool-evidence");
		equal(providers.length, 2, "Root and nested server evidence render without execution cards");
		for (const provider of providers) {
			check(!provider.open && !provider.closest("details[data-tool-call-id]"), "Provider is collapsed evidence, not client execution");
			provider.dataset.proof = "provider-server-evidence"; provider.open = true; provider.dispatchEvent(new Event("toggle"));
			check(provider.textContent?.includes("rate_limit") && provider.textContent?.includes("meaningful future field"), "Meaningful server errors and unknown diagnostics remain discoverable");
			check(!provider.textContent?.includes("OPAQUE-PROVIDER-BYTES") && !provider.querySelector("a, .file-link, img, iframe"), "Opaque provider data hidden and evidence inert");
			copied(provider, "Provider result  \t", "Copy exact received text (block.content.0.title)");
		}
		send(proof.gapReconnect); send(proof.gapReconnect);
		equal(card("gap-async"), asyncCard, "Reconnect preserves settled card identity");
		equal(card("GapWorker:gap-device"), device, "Reconnect preserves effective nested card identity");
		equal(element(".tool-output pre", card("gap-root-device")).textContent, "Device background settled output", "Reconnect retains normalized root device completed output");
		// Exercise legacy raw-only history using the actual received host raw frames, not invented speaker/text data.
		const rawEvents = proof.historyLive.flatMap(message => { const ev = message.ev as Data | undefined; return ev && ["live_phase", "live_transcript", "live_end"].includes(String(ev.type)) ? [ev] : []; });
		send({ ...proof.initial, meta: { ...meta, id: "legacy-raw-proof" }, conversationId: "legacy-raw-proof", runtimeEvents: rawEvents });
		const recovered = element<HTMLDetailsElement>(".pilot-voice"); recovered.open = true; recovered.dataset.proof = "raw-voice-history";
		equal(recovered.querySelectorAll(".record-turn").length, 6, "Legacy raw-only reload recovers full received turns");
		check(!recovered.querySelector("button, audio, video, input") && element(".voicebar").classList.contains("hidden"), "Historical voice replay has no capture/playback controls");
		for (const frame of proof.historyTerminal) if ((frame.ev as Data | undefined)?.type === "live_end") send(frame);
		equal(recovered.querySelectorAll(".record-turn").length, 6, "Later live end retains recovered pre-reload prefix");
		const canonical = proof.historyLive.flatMap(message => { const ev = message.ev as Data | undefined; const received = ev?.message as Data | undefined; return received?.customType === "pilot-voice" ? [received] : []; }).at(-1);
		check(canonical, "Host produced canonical voice snapshot for actual raw segment");
		send({ ...proof.initial, meta: { ...meta, id: "legacy-raw-proof" }, conversationId: "legacy-raw-proof", messages: [...proof.initial.messages as unknown[], canonical], runtimeEvents: rawEvents });
		equal(document.querySelectorAll(".pilot-voice").length, 1, "Canonical same-segment snapshot replaces historical raw fallback authority");
		send(proof.gapReconnect);
	});
	run("routine Plexus refresh keeps welcome live and on reconnect while other notifications remain visible", () => {
		send(proof.notifications.initial);
		proof.notifications.quiet.forEach(send);
		check(!element(".empty").classList.contains("hidden"), "Routine refresh must leave the welcome visible");
		equal(document.querySelectorAll(".notice").length, 0, "Routine refresh creates no live notice");
		send(proof.notifications.quietReconnect);
		check(!element(".empty").classList.contains("hidden"), "Reconnect must retain the welcome after routine refresh");
		equal(document.querySelectorAll(".notice").length, 0, "Routine refresh creates no retained notice");
		proof.notifications.visible.forEach(send);
		function visibleNotices(): void {
			const notices = [...document.querySelectorAll<HTMLElement>(".notice")];
			equal(notices.length, proof.notifications.expected.length, "Every consequential notification is visible exactly once");
			for (const [index, expected] of proof.notifications.expected.entries()) {
				check(notices[index].classList.contains(expected.level), `Notice ${index} retains ${expected.level} severity`);
				check(notices[index].textContent?.includes(expected.message), `Notice ${index} retains its full message`);
			}
		}
		visibleNotices();
		check(element(".empty").classList.contains("hidden"), "Consequential notices still replace the welcome");
		send(proof.notifications.reconnect);
		visibleNotices();
	});
	run("read cards keep scoped sources, retained snapshots and independent evidence settings on live output and replay", () => {
		const { read } = proof;
		const meta = proof.initial.meta as Data;
		const empty = { ...proof.initial, meta: { ...meta, id: "read-proof-bootstrap" }, conversationId: "read-proof-bootstrap" };
		const noEvidence: ReadEvidenceSettings = { showOriginalOutput: false, showCompleteArguments: false, showRawResultEvidence: false };
		const allEvidence: ReadEvidenceSettings = { showOriginalOutput: true, showCompleteArguments: true, showRawResultEvidence: true };
		function configure(readEvidence: ReadEvidenceSettings): void {
			configureEvidence({ read: allEvidence }, readEvidence);
		}
		function expand(details: HTMLDetailsElement): void {
			details.open = true;
			details.dispatchEvent(new Event("toggle"));
		}
		const opens = () => posted.filter(post => post.type === "openFile" || post.type === "openLink" || post.type === "openDiff");
		function opened(before: number, path: string, line?: number): void {
			const requests = opens();
			equal(requests.length, before + 1, "Deliberate action requests exactly one open through the production bridge");
			equal(requests.at(-1)?.type, "openFile", "Read file action posts openFile");
			equal(requests.at(-1)?.path, path, "Open uses the returned local path");
			equal(requests.at(-1)?.line, line, "Open uses a source line only when one is available");
		}
		function fileAction(current: HTMLDetailsElement, label: string, line?: number): HTMLElement {
			const summary = element(":scope > summary", current);
			const action = element<HTMLAnchorElement>(".read-action > a.file-link", summary);
			equal(action.getAttribute("aria-label"), `Open current file: ${label}${line === undefined ? "" : `, line ${line}`}`, "Icon opener names its current destination");
			equal(action.title, "Open current file", "Icon opener has a tooltip");
			check(!action.textContent?.trim() && action.querySelector('[aria-hidden="true"] svg'), "File opener shows only a decorative icon");
			const box = action.getBoundingClientRect();
			const border = current.getBoundingClientRect();
			const header = summary.getBoundingClientRect();
			check(box.width > 0 && box.height > 0 && box.left > border.left && box.right < border.right && box.top > border.top && box.bottom < border.bottom, "Read opener is visibly inset within the card border");
			check(box.top >= header.top && box.bottom <= header.bottom, "Read opener stays within the disclosure header");
			for (const badge of summary.querySelectorAll(".tbadges .status-pill")) {
				check(badge.compareDocumentPosition(action) & Node.DOCUMENT_POSITION_FOLLOWING, "Read opener follows evidence badges in the header");
			}
			return action;
		}
		function evidencePane(current: HTMLDetailsElement, selector: string, enabled: boolean): HTMLDetailsElement {
			const pane = element<HTMLDetailsElement>(selector, current);
			equal(pane.classList.contains("hidden"), !enabled, `${current.dataset.toolCallId} ${selector} is independently controlled`);
			equal(pane.getClientRects().length > 0, enabled, `${current.dataset.toolCallId} ${selector} has matching rendered visibility`);
			if (enabled) expand(pane);
			return pane;
		}
		function readEvidence(current: HTMLDetailsElement, batch: HTMLDetailsElement, settings: ReadEvidenceSettings): void {
			const original = evidencePane(current, ".read-original", settings.showOriginalOutput);
			if (settings.showOriginalOutput) {
				const output = element(".tool-output pre", original);
				check(output.getClientRects().length > 0, "Enabled original output is visible when expanded");
				equal(output.textContent, read.original, "Original tool output remains separate and complete");
			}
			const notices = element(".read-notices", current);
			check(!notices.closest(".read-original") && notices.getClientRects().length > 0, "Appended read diagnostics stay visible outside optional original output");
			for (const notice of read.notices) check(notices.textContent?.includes(notice), `Read diagnostics retain ${notice}`);
			for (const [tool, path, rawKey, expectedRaw] of [
				[current, read.requested, "resolvedPath", read.resolved],
				[batch, read.targets.join("; "), "displayReadTargetLinks", [null, read.targetPath, null]],
			] as const) {
				const input = evidencePane(tool, ".tool-input", settings.showCompleteArguments);
				if (settings.showCompleteArguments) equal(element("pre", input).textContent, JSON.stringify({ path }, null, 2), "Complete arguments preserve the original request");
				const raw = evidencePane(tool, ".tool-structured", settings.showRawResultEvidence);
				if (settings.showRawResultEvidence) {
					const details = JSON.parse(element("pre", raw).textContent ?? "") as Data;
					equal(JSON.stringify(details[rawKey]), JSON.stringify(expectedRaw), "Raw result evidence retains the received destinations");
				}
			}
			const combined = element(".read-combined-output", batch);
			check(!combined.parentElement?.closest(".read-targets, .read-source"), "Combined output is separate from the individual target sections");
			check(combined.textContent?.includes("Combined read output"), "The fallback is labeled as combined read output");
			const fallback = element("pre", combined);
			check(fallback.getClientRects().length > 0 && !batch.querySelector(".read-original:not(.hidden)"), "Combined output stays visible as the primary fallback, not as original-output evidence");
			equal(fallback.textContent, read.mixedOutput, "Mixed fallback retains every received line");
		}
		function snapshot(current: HTMLDetailsElement): void {
			equal(element(".tname", current).textContent, "Read", "Returned read uses the settled title");
			const summary = element(".tsummary", current);
			const heading = summary.textContent ?? "";
			check(heading.includes("src/session/status.ts") && heading.includes("lines 18–19, 43–44") && !heading.includes("requested"), "Heading shows the corrected path and only the returned ranges");
			check(!current.querySelector(":scope > summary .status-pill"), "Truncated read has no separate evidence badge");
			const status = element(':scope > summary .card-icon[data-tone="warning"]', current);
			equal(status.getAttribute("aria-label"), "Truncated", "Warning icon describes truncation instead of claiming complete output");
			equal(status.title, "Truncated", "Truncated output has a matching tooltip");
			check(status.getClientRects().length > 0, "Truncation warning icon is visible in the read header");
			const outcome = element<HTMLElement>(":scope > summary .tool-outcome", current);
			check(!outcome.hidden && outcome.getClientRects().length > 0, "Truncation status is visible plain text without hover");
			equal(outcome.textContent, "Truncated", "Visible outcome identifies incomplete read output");
			expand(current);
			equal([...current.querySelectorAll(".read-gutter")].map(row => row.textContent).join(","), "18,19,,43,44", "Gap has no invented source number and the last blank row has its actual number");
			equal([...current.querySelectorAll(".read-code-row code")].map(row => row.textContent).join("\n"), read.lines.join("\n"), "Disjoint snapshot keeps literal returned lines, the gap marker and final blank row");
			const from = posted.length;
			element<HTMLElement>('vscode-button[title="Copy read snapshot"]', current).click();
			equal(posted.length, from + 1, "Snapshot copy emits one post");
			equal(posted.at(-1)?.type, "copy", "Snapshot copy uses the production bridge");
			equal(posted.at(-1)?.text, read.lines.join("\n"), "Snapshot copy preserves the final blank row");
		}
		function structuralSummary(current: HTMLDetailsElement): HTMLElement {
			expand(current);
			const heading = element(".tsummary", current).textContent ?? "";
			check(heading.includes("Structural summary") && !/\blines? \d/.test(heading), "Summary heading does not claim returned source coverage");
			const summary = element(".read-structural-summary", current);
			const output = element("pre", summary);
			check(output.getClientRects().length > 0 && !summary.closest(".read-original"), "Structural summary is visible without enabling evidence");
			equal(output.textContent, read.summaryText, "Structural summary retains its returned text");
			check(summary.textContent?.includes("2 spans elided") && summary.textContent.includes("12 lines elided"), "Structural summary shows the supplied elision counts");
			check(!current.querySelector(".read-gutter, .read-snapshot"), "Structural summary does not get a numbered source gutter");
			const action = fileAction(current, read.summaryPath);
			check(!action.hasAttribute("data-line"), "Summary projection does not supply a synthetic action line");
			return action;
		}
		function mismatchedProjection(current: HTMLDetailsElement): HTMLElement {
			expand(current);
			const fallback = element(".tool-output pre", current);
			check(fallback.getClientRects().length > 0 && !fallback.closest(".read-original"), "An unverified projection cannot hide received output behind evidence settings");
			equal(fallback.textContent, read.mismatchedOutput, "Fallback keeps all received content when its body disagrees with the display projection");
			equal(element(".read-fallback > .read-target", current).textContent, "Received output", "The fallback heading names the evidence, not the file already named in the card header");
			check(!current.querySelector(".read-notices"), "An unverified body cannot establish a separate notice boundary");
			check(!current.querySelector(".read-snapshot, .read-gutter"), "An unverified projection cannot render a numbered snapshot");
			equal(element(".tsummary", current).textContent, `${read.mismatchPath} · lines 7-9,90-95 requested`, "The heading keeps the request without claiming returned coverage");
			return fileAction(current, read.mismatchPath, 7);
		}
		function mixedTarget(batch: HTMLDetailsElement): HTMLElement {
			expand(batch);
			check(element(".tsummary", batch).textContent?.includes("3 targets"), "Mixed result retains target count");
			equal(element(":scope > summary .tbadges .status-pill.warning", batch).textContent, "1 failed", "Mixed result displays a target failure badge");
			const status = element(':scope > summary .card-icon[data-tone="warning"]', batch);
			equal(status.getAttribute("aria-label"), "Read targets failed", "Mixed result identifies the warning without claiming all targets failed");
			equal(status.title, "Read targets failed", "Target warning has a matching tooltip");
			check(!batch.querySelector(":scope > summary .tool-outcome:not([hidden])"), "Target failure badge needs no additional outcome label");
			check(!batch.querySelector(".read-snapshot, :scope > summary .read-action a"), "A batch has neither one snapshot nor one global file destination");
			const notes = element(".read-notes", batch);
			check(notes.getClientRects().length > 0 && notes.textContent?.includes("Could not read src/session/missing.ts: no such file"), "Structured read notes remain visible");
			const rows = [...batch.querySelectorAll<HTMLLIElement>(".read-targets > li")];
			equal(rows.length, read.targets.length, "Each mixed target has its own list item");
			const sources = rows.map(row => {
				const sections = row.querySelectorAll(":scope > section.read-source");
				equal(sections.length, 1, "Each list item has one distinct read source section");
				return sections[0];
			});
			equal(sources.map(source => element(".read-target > span", source).textContent).join("\n"), read.targets.join("\n"), "Mixed source labels stay in received order");
			check(!rows[0].querySelector("a, [role=link]") && !rows[2].querySelector("a, [role=link]"), "Targets with null links remain inert without shifting the local destination");
			return element(".read-target > .file-link", sources[1]);
		}
		const before = opens().length;
		send(empty); send(proof.initial);
		read.start.forEach(send);
		const current = card("gap-read"); current.open = false;
		equal(element(".tname", current).textContent, "Reading", "Read starts as a request");
		const running = element(':scope > summary .card-icon[data-tone="busy"]', current);
		equal(running.getAttribute("aria-label"), "Running", "Running read exposes the active status");
		equal(running.title, "Running", "Running read has a matching tooltip");
		check(!current.querySelector(":scope > summary .tool-outcome:not([hidden])"), "Running read does not show redundant outcome text");
		check(element(".tsummary", current).textContent?.includes("lines 19-22,43-47,91-94 requested") && !current.querySelector(".read-snapshot"), "Requested selectors are not presented as returned lines");
		const action = fileAction(current, "status.ts", 19);
		action.focus();
		read.returned.forEach(send);
		equal(fileAction(current, "src/session/status.ts", 18), action, "Correcting the target retains the same opener");
		equal(document.activeElement, action, "Correction keeps focus on the in-header opener");
		equal(opens().length, before, "Starting and receiving reads never opens an editor or link");
		check(!action.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })), "Enter is handled by the opener rather than the disclosure");
		opened(before, read.resolved, 18);
		check(!current.open, "Enter on the in-header opener does not expand the closed read disclosure");
		const duration = element(":scope > summary .tool-duration", current);
		const summaryRight = element(":scope > summary", current).getBoundingClientRect().right;
		const durationBox = duration.getBoundingClientRect();
		check(summaryRight - durationBox.right <= 12 && action.getBoundingClientRect().right <= durationBox.left, "Read header ends with the file action followed by the right-aligned duration");
		check(!current.parentElement!.querySelector(":scope > .tool-duration"), "Read has no duration footer");
		check(duration.textContent?.trim() && duration.getClientRects().length > 0, "A settled read with live timing shows its duration while collapsed");
		configure(noEvidence);
		snapshot(current);
		const batch = card("gap-read-mixed");
		mixedTarget(batch);
		readEvidence(current, batch, noEvidence);
		structuralSummary(card("gap-read-summary"));
		mismatchedProjection(card("gap-read-mismatch"));
		const skill = card("gap-read-skill");
		expand(skill);
		fileAction(skill, "review/references/verification.md", 1);
		equal(element(".read-code", skill).querySelector("code")?.textContent, "# Independent Verification", "Native skill provenance does not prevent a verified retained snapshot");
		check(!skill.querySelector(".read-fallback, .read-notices") && !skill.querySelector(".tbody")?.textContent?.includes(read.skill.path), "Expanded skill output does not repeat its backing path");
		check(element(".tool-availability", skill).textContent?.includes(read.skill.uri), "Distinct skill URI remains visible");
		configure({ ...noEvidence, showOriginalOutput: true });
		const skillOriginal = evidencePane(skill, ".read-original", true);
		equal(element("pre", skillOriginal).textContent, read.skill.original, "Original skill output retains its exact provenance line and body");
		configure(noEvidence);
		for (const key of ["showOriginalOutput", "showCompleteArguments", "showRawResultEvidence"] as const) {
			const only = { ...noEvidence, [key]: true };
			configure(only);
			readEvidence(current, batch, only);
		}
		configure(allEvidence);
		readEvidence(current, batch, allEvidence);
		check(duration.getClientRects().length > 0, "Read duration stays visible while expanded");
		send(proof.gapReconnect);
		equal(card("gap-read"), current, "Reconnect preserves the live read card");
		check(current.open && element<HTMLDetailsElement>(".read-original", current).open, "Reconnect preserves read and original output disclosures");
		send(empty);
		check(!document.querySelector('[data-tool-call-id="gap-read"]'), "Cold replay starts without the live read card");
		send(proof.gapReconnect);
		const replay = card("gap-read");
		snapshot(replay);
		const replayDuration = element(":scope > summary .tool-duration", replay);
		equal(replayDuration.textContent, "", "Cold replay without observed timing leaves the header slot blank");
		check(!replayDuration.getClientRects().length, "Cold replay does not display a read duration");
		const replayBatch = card("gap-read-mixed");
		const localTarget = mixedTarget(replayBatch);
		readEvidence(replay, replayBatch, allEvidence);
		configure(noEvidence);
		readEvidence(replay, replayBatch, noEvidence);
		const summaryAction = structuralSummary(card("gap-read-summary"));
		const mismatchAction = mismatchedProjection(card("gap-read-mismatch"));
		equal(opens().length, before + 1, "Inspecting, reconnecting and cold read replay never opens anything");
		replay.open = false;
		fileAction(replay, "src/session/status.ts", 18).click();
		opened(before + 1, read.resolved, 18);
		check(!replay.open, "Clicking the in-header opener does not expand the closed replayed read");
		localTarget.click();
		opened(before + 2, read.targetPath, 7);
		summaryAction.click();
		opened(before + 3, read.summaryResolved);
		check(summaryAction.closest("details")?.open, "Clicking the in-header opener does not collapse an expanded read");
		mismatchAction.click();
		opened(before + 4, read.mismatchResolved, 7);
	});
	send(proof.gapReconnect);
	const specimens: Array<[string, string]> = [["Settled background output", '[data-tool-call-id="gap-async"]'], ["Nested device start-first", '[data-tool-call-id="GapWorker:gap-device"]'], ["Distinct A/B media", '[data-tool-call-id="GapWorker:gap-media"]'], ["Fetched BTW history", ".side-q"], ["Voice retained history", ".pilot-voice"], ["Provider server evidence", ".server-tool-evidence"]];
	specimens.push(["Retained read snapshot", '[data-tool-call-id="gap-read"]']);
	const navigation = document.createElement("nav"); navigation.setAttribute("aria-label", "Event gap proof specimens");
	for (const [index, [label, selector]] of specimens.entries()) {
		const target = document.querySelector<HTMLElement>(selector); if (!target) continue;
		target.id = `event-proof-${index}`; target.dataset.proof = label;
		const button = document.createElement("button"); button.textContent = label;
		button.onclick = () => { const current = document.querySelector<HTMLElement>(selector); if (!current) return; for (let node: HTMLElement | null = current; node; node = node.parentElement) if (node instanceof HTMLDetailsElement) node.open = true; current.scrollIntoView({ block: "center" }); current.querySelector<HTMLElement>("summary")?.focus(); };
		navigation.append(button);
	}
	const rawVoiceButton = document.createElement("button"); rawVoiceButton.textContent = "Raw historical voice recovery";
	rawVoiceButton.onclick = () => {
		const meta = proof.initial.meta as Data;
		const runtimeEvents = proof.historyLive.flatMap(message => { const ev = message.ev as Data | undefined; return ev && ["live_phase", "live_transcript", "live_end"].includes(String(ev.type)) ? [ev] : []; });
		send({ ...proof.initial, meta: { ...meta, id: "legacy-raw-proof" }, conversationId: "legacy-raw-proof", runtimeEvents });
		const history = element<HTMLDetailsElement>(".pilot-voice"); history.open = true; history.dataset.proof = "raw-voice-history"; history.scrollIntoView({ block: "start" }); history.querySelector<HTMLElement>("summary")?.focus();
	};
	const restoreProof = document.createElement("button"); restoreProof.textContent = "Restore all event-gap specimens"; restoreProof.onclick = () => { send(proof.gapReconnect); for (const disclosure of document.querySelectorAll<HTMLDetailsElement>(".subagent, details.tool")) disclosure.open = true; };
	navigation.append(rawVoiceButton, restoreProof);
	const quietRefresh = document.createElement("button"); quietRefresh.textContent = "Plexus refresh: welcome retained";
	quietRefresh.onclick = () => { send(proof.notifications.initial); proof.notifications.quiet.forEach(send); send(proof.notifications.quietReconnect); };
	const visibleNotifications = document.createElement("button"); visibleNotifications.textContent = "Plexus refresh: consequential notices";
	visibleNotifications.onclick = () => { send(proof.notifications.initial); send(proof.notifications.reconnect); };
	navigation.append(quietRefresh, visibleNotifications);
	document.body.prepend(navigation);
	// Leave a useful, expanded interactive proof page for manual inspection/screenshots.
	for (const disclosure of document.querySelectorAll<HTMLDetailsElement>(".subagent, details.tool")) disclosure.open = true;
	element("#test-result").textContent = encodeURIComponent(JSON.stringify(results));
}

test("real host-to-production-browser complete output, terminal enrichment and reconnect proof", async t => {
	const executable = chromium();
	const h = await launch(t, { env: { FAKE_OMP_CHUNK_BYTES: "16384", FAKE_OMP_BTW_HISTORY: JSON.stringify([{ id: "fetched-history", question: "Fetched history question", answer: "Fetched history answer", status: "complete" }]) } });
	const { client, snapshot: initial } = await h.connect();
	const notificationHost = await launch(t);
	const { client: notificationClient, snapshot: notificationInitial } = await notificationHost.connect();
	const quietFrames: OmpFrame[] = [0, 1, 60, 1234].flatMap(count => [undefined, "info"].map(notifyType => ({ type: "extension_ui_request", method: "notify", id: `refresh-${count}-${notifyType ?? "default"}`, message: `Refreshed ${count} Plexus models`, ...(notifyType === undefined ? {} : { notifyType }) })));
	const quiet = await emit(notificationClient, "quiet-refresh", quietFrames);
	assert.deepEqual(quiet, [], "Routine successful refresh must not be broadcast");
	const { snapshot: quietReconnect } = await notificationHost.connect();
	assert.equal(quietReconnect.messages.length, 0, "Routine successful refresh must not be retained");
	const expected = [
		{ message: "Refreshed 60 Plexus models", level: "warning", notifyType: "warning" },
		{ message: "Refreshed 60 Plexus models", level: "error", notifyType: "error" },
		{ message: "Refreshed 60 Plexus models", level: "warning", notifyType: "warn" },
		{ message: "Plexus credentials require renewal", level: "info", notifyType: "info" },
		{ message: "Other extension information", level: "info", notifyType: undefined },
		{ message: "Refreshed 60 Plexus models; restart required", level: "info", notifyType: "info" },
	];
	const visible = await emit(notificationClient, "visible-notifications", expected.map(({ message, notifyType }, index) => ({ type: "extension_ui_request", method: "notify", id: `visible-${index}`, message, ...(notifyType === undefined ? {} : { notifyType }) })));
	assert.equal(visible.length, expected.length, "Other notifications must all be broadcast");
	const { snapshot: notificationReconnect } = await notificationHost.connect();
	const notifications = { initial: projectSnapshot(notificationInitial), quiet, quietReconnect: projectSnapshot(quietReconnect), visible, reconnect: projectSnapshot(notificationReconnect), expected };
	const text = ["<script>window.receivedOutputExecuted = true</script> BEGIN", ...Array.from({ length: 180 }, (_, index) => `${index}: ${"complete received output \t ".repeat(36)}`), "END complete received output  \t"].join("\n");
	const tinyPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf1sAAAAASUVORK5CYII=";
	const imageData = Buffer.concat([Buffer.from(tinyPng, "base64"), Buffer.alloc(150_000)]).toString("base64");
	const image = { type: "image", mimeType: "image/png", data: imageData, alt: "Complete host mixed-media image" };
	const args = { code: text };
	const assistantText = `Assistant ${"complete message ".repeat(10_000)} END`;
	const thinking = `Thinking ${"complete reasoning ".repeat(8_000)} END`;
	const result = (prefix: string): Data => ({ content: [{ type: "text", text: `${prefix}${text}` }, image], details: { stderr: "original stderr" } });
	const nested = (id: string, event: OmpFrame): OmpFrame => ({ type: "subagent_event", payload: { id, event } });
	const liveFrames: OmpFrame[] = [
		{ type: "message_end", messageId: "large-assistant", message: { role: "assistant", timestamp: 1, content: [{ type: "text", text: assistantText }, { type: "thinking", thinking }] }, assistantMessageEvent: { type: "done", delta: "REDUNDANT-DELTA-MUST-NOT-RENDER" } },
		{ type: "tool_execution_start", toolCallId: "owned-tool", toolName: "unknown_tool", args: { command: text } },
		{ type: "tool_execution_end", toolCallId: "owned-tool", toolName: "unknown_tool", result: result("ROOT ") },
		{ type: "tool_execution_start", toolCallId: "device", toolName: "write", args: { path: "xd://eval", content: JSON.stringify(args) } },
		{ type: "tool_execution_end", toolCallId: "device", toolName: "write", result: { content: [{ type: "text", text: `DEVICE ${text}` }, image], details: { xdev: { mode: "execute", tool: "eval", args, inner: { stderr: text, status: "complete" } } } } },
	];
	for (const [id, prefix] of [["FailedWorker", "FAILED "], ["CancelledWorker", "CANCELLED "]]) {
		liveFrames.push(
			{ type: "tool_execution_start", toolCallId: `parent-${id}`, toolName: "task", args: {} },
			{ type: "subagent_lifecycle", payload: { id, status: "started", agent: "task", parentToolCallId: `parent-${id}` } },
			nested(id, { type: "tool_execution_start", toolCallId: "owned-tool", toolName: "unknown_tool", args: { command: text, owner: id } }),
			nested(id, { type: "tool_execution_end", toolCallId: "owned-tool", toolName: "unknown_tool", isError: true, result: result(prefix) }),
		);
	}
	const live = await emit(client, "live", liveFrames);
	const terminal = await emit(client, "terminal", [
		{ type: "subagent_lifecycle", payload: { id: "FailedWorker", status: "failed", error: "original failed execution" } },
		{ type: "subagent_lifecycle", payload: { id: "CancelledWorker", status: "aborted", error: "original cancelled execution" } },
		{ type: "extension_ui_request", id: "before-late-diagnostics", method: "notify", notifyType: "info", message: "Both workers are settled; awaiting late diagnostics" },
	]);
	const late = await emit(client, "late", [
		nested("FailedWorker", { type: "tool_execution_end", toolCallId: "owned-tool", toolName: "unknown_tool", result: { details: { lateDiagnostic: text } } }),
		nested("CancelledWorker", { type: "tool_execution_end", toolCallId: "owned-tool", toolName: "unknown_tool", result: { details: { lateDiagnostic: text } } }),
	]);
	const historyLive = await emit(client, "history-live", [
		{ type: "live_phase", phase: "listening" },
		...Array.from({ length: 6 }, (_, index) => ({ type: "live_transcript", role: index % 2 ? "assistant" : "user", turn: Math.floor(index / 2), text: `${index} ${text}`, final: index < 5 })),
		{ type: "extension_ui_request", id: "history-secret", method: "input", title: "Access token", secret: true },
		{ type: "extension_ui_request", id: "history-notice", method: "notify", notifyType: "warning", message: text },
	]);
	const historyFrom = client.mark();
	client.send({ t: "ui_response", res: { id: "history-secret", value: "NEVER-REPLAY-TOKEN" } });
	await client.waitFor("ui_resolved", message => message.id === "history-secret", historyFrom);
	await emit(client, "history-terminal", [{ type: "live_end", error: "Microphone interrupted" }]);
	const historyTerminal = client.msgs.slice(historyFrom).flatMap<Data>(message => {
		if (message.t === "ui_resolved") return [{ type: "uiResolved", id: message.id }];
		if (message.t !== "event") return [];
		const ev = slimFrame(message.ev);
		return ev ? [{ type: "event", ev }] : [];
	});
	await client.close();
	const { client: reconnectClient, snapshot: reconnect } = await h.connect("browser-proof-reconnect");
	const serverBlock = { type: "anthropicServerTool", block: { type: "web_search_tool_result", content: [{ type: "web_search_result", title: "Provider result  \t", url: "https://example.test/evidence", encrypted_content: "OPAQUE-PROVIDER-BYTES" }, { type: "web_search_tool_result_error", error_code: "rate_limit" }], query: "complete query", futureDiagnostic: "meaningful future field" } };
	const gapStart = await emit(reconnectClient, "gaps-start", [
		{ type: "tool_execution_start", toolCallId: "gap-async", toolName: "bash", args: { command: "background-proof" } },
		{ type: "tool_execution_update", toolCallId: "gap-async", toolName: "bash", partialResult: { content: "Ordinary launch progress" } },
		{ type: "tool_execution_start", toolCallId: "gap-root-device", toolName: "write", args: { path: "xd://bash", content: JSON.stringify({ command: "device background" }) } },
		{ type: "tool_execution_end", toolCallId: "gap-root-device", toolName: "write", result: { content: "Device background accepted", details: { xdev: { mode: "execute", tool: "bash", args: { command: "device background" }, inner: { async: { jobId: "device-job", state: "running" }, launchDiagnostic: "Device original diagnostic" } } } } },
		{ type: "tool_execution_end", toolCallId: "gap-async", toolName: "bash", result: { content: "Background accepted", details: { async: { jobId: "gap-job", state: "running" } } } },
		{ type: "subagent_lifecycle", payload: { id: "GapWorker", status: "started", agent: "task" } },
		nested("GapWorker", { type: "tool_execution_start", toolCallId: "gap-nested-async", toolName: "bash", args: { command: "nested background proof" } }),
		nested("GapWorker", { type: "tool_execution_end", toolCallId: "gap-nested-async", toolName: "bash", result: { content: "Nested accepted", details: { async: { jobId: "nested-gap-job", state: "running" } } } }),
		nested("GapWorker", { type: "message_end", messageId: "same-diagnostic", message: { role: "assistant", content: [{ type: "text", text: "Same diagnostic message" }], warning: "First warning evidence" } }),
		nested("GapWorker", { type: "message_end", messageId: "device-first", message: { role: "assistant", content: [{ type: "toolCall", id: "gap-device", name: "write", arguments: { path: "xd://eval", content: JSON.stringify({ language: "js", code: "print('device proof')" }) } }, serverBlock] } }),
		nested("GapWorker", { type: "tool_execution_start", toolCallId: "gap-device", toolName: "write", args: { path: "xd://eval", content: JSON.stringify({ language: "js", code: "print('device proof')" }) } }),
		nested("GapWorker", { type: "tool_execution_end", toolCallId: "gap-device", toolName: "write", result: { content: "Device first output", details: { xdev: { mode: "execute", tool: "eval", args: { language: "js", code: "print('device proof')" }, inner: { status: "complete" } } } } }),
		nested("GapWorker", { type: "tool_execution_end", toolCallId: "gap-media", toolName: "unknown_tool", result: { content: [{ type: "text", text: "Media A" }, image], details: { diagnostic: "A diagnostic" } } }),
		{ type: "message_end", messageId: "gap-server", message: { role: "assistant", content: [serverBlock] } },
		{ type: "btw_record", record: { id: "gap-btw", question: "Original complete question", answer: "Original complete answer", status: "complete" } },
		{ type: "btw_record", record: { id: "gap-btw", question: "Original complete question", answer: "Original complete answer", status: "complete", followUps: [{ question: "Follow-up running question", answer: "", status: "running" }] } },
	]);
	const gapEnd = await emit(reconnectClient, "gaps-end", [
		{ type: "tool_execution_update", toolCallId: "gap-async", toolName: "bash", partialResult: { content: "Settled background complete output", details: { async: { jobId: "gap-job", state: "completed" }, stderr: "Background retained diagnostic" } } },
		{ type: "tool_execution_update", toolCallId: "gap-root-device", toolName: "write", partialResult: { content: "Device background settled output", details: { async: { jobId: "device-job", state: "completed" }, settledDiagnostic: "Device final diagnostic" } } },
		{ type: "message_end", messageId: "wrong-job-result", message: { role: "toolResult", toolCallId: "gap-async", toolName: "bash", isError: true, content: "REJECTED-WRONG-JOB-RESULT", details: { async: { jobId: "wrong-job", state: "completed" } } } },
		{ type: "tool_execution_update", toolCallId: "gap-async", toolName: "bash", args: { command: "wrong job must not replace args" }, partialResult: { content: "REJECTED-WRONG-JOB", details: { async: { jobId: "wrong-job", state: "completed" } } } },
		{ type: "tool_execution_update", toolCallId: "gap-async", toolName: "bash", partialResult: { content: "REJECTED-STALE-RUNNING", details: { async: { jobId: "gap-job", state: "running" } } } },
		nested("GapWorker", { type: "tool_execution_update", toolCallId: "gap-nested-async", toolName: "bash", partialResult: { content: "Nested background settled output", details: { async: { jobId: "nested-gap-job", state: "completed" }, stderr: "Nested background diagnostic" } } }),
		nested("GapWorker", { type: "message_end", messageId: "same-diagnostic", message: { role: "assistant", content: [{ type: "text", text: "Same diagnostic message" }], warning: "Second warning evidence" } }),
		nested("GapWorker", { type: "tool_execution_end", toolCallId: "gap-media", toolName: "unknown_tool", result: { content: [{ type: "text", text: "Media B" }, { ...image, alt: "Distinct media B" }], details: { diagnostic: "B diagnostic" } } }),
		nested("GapWorker", { type: "tool_execution_end", toolCallId: "gap-media", toolName: "unknown_tool", result: { content: [{ type: "text", text: "Media A" }, image], details: { diagnostic: "A diagnostic" } } }),
		{ type: "btw_delta", recordId: "gap-btw", delta: "Follow-up delta answer" },
		{ type: "btw_record", record: { id: "gap-btw", question: "Original complete question", answer: "Original complete answer", status: "complete", followUps: [{ question: "Follow-up running question", answer: "Follow-up delta answer", error: "Follow-up failed diagnostic", status: "error" }] } },
	]);
	const requested = "status.ts:19-22,43-47,91-94";
	const resolved = `${initial.meta.cwd}/src/session/status.ts`;
	const lines = ["export const status = {", "  ready: true,  ", "…", "  waiting: makeState(),", ""];
	const notices = [
		"[Range 43-47 stopped before line 45 at the 50.0KB read budget. Use src/session/status.ts:45-47 to continue]",
		"[Range 91-94 is beyond end of file (80 lines total); skipped]",
	];
	const original = ["[Path 'status.ts' not found; resolved to 'src/session/status.ts' via suffix match]", `18|${lines[0]}`, `19|${lines[1]}`, lines[2], `43|${lines[3]}`, `44|${lines[4]}`, ...notices].join("\n");
	const summaryPath = "src/session/registry.ts";
	const summaryResolved = `${initial.meta.cwd}/${summaryPath}`;
	const summaryLines = ["export const createRegistry = () => { … };", "export const clearRegistry = () => { … };"];
	const summaryText = summaryLines.join("\n");
	const summaryOriginal = [...summaryLines, "", `[…12ln elided; re-read needed ranges with ${summaryPath}:1-8,10-17]`].join("\n");
	const mismatchPath = "src/session/mismatch.ts";
	const mismatchResolved = `${initial.meta.cwd}/${mismatchPath}`;
	const mismatchedOutput = ["8|export const value = true;", "9|export const other = 0;", "[Range 90-95 is beyond end of file (12 lines total); skipped]"].join("\n");
	const skillUri = "skill://review/references/verification.md";
	const skillPath = `${initial.meta.cwd}/review/references/verification.md`;
	const skillText = "# Independent Verification\n\nRead-only verification.";
	const skill = { uri: skillUri, path: skillPath, original: `[Skill file: ${skillPath}]\n${skillText}` };
	const targets = ["https://example.invalid/read-guide", "src/session/draft.ts:7-8", "src/session/missing.ts"];
	const targetPath = `${initial.meta.cwd}/src/session/draft.ts`;
	const mixedOutput = ["Guide output", "Draft output", "Could not read src/session/missing.ts: no such file"].join("\n");
	const readStart = await emit(reconnectClient, "read-start", [
		{ type: "tool_execution_start", toolCallId: "gap-read", toolName: "read", args: { path: requested } },
		{ type: "tool_execution_start", toolCallId: "gap-read-mixed", toolName: "read", args: { path: targets.join("; ") } },
		{ type: "tool_execution_start", toolCallId: "gap-read-skill", toolName: "read", args: { path: skill.uri } },
		{ type: "tool_execution_start", toolCallId: "gap-read-summary", toolName: "read", args: { path: summaryPath } },
		{ type: "tool_execution_start", toolCallId: "gap-read-mismatch", toolName: "read", args: { path: `${mismatchPath}:7-9,90-95` } },
	]);
	const readReturned = await emit(reconnectClient, "read-returned", [
		{ type: "tool_execution_end", toolCallId: "gap-read", toolName: "read", result: { content: [{ type: "text", text: original }], details: {
			resolvedPath: resolved, suffixResolution: { from: "status.ts", to: "src/session/status.ts" },
			rowPrefixes: true, displayContent: { text: lines.join("\n"), startLine: 18, lineNumbers: [18, 19, null, 43, 44] },
			truncation: { truncated: true, totalLines: 80, outputLines: 4, lastLinePartial: false },
		} } },
		{ type: "tool_execution_end", toolCallId: "gap-read-mixed", toolName: "read", result: {
			content: [{ type: "text", text: mixedOutput }],
			details: { displayReadTargets: targets, displayReadTargetLinks: [null, targetPath, null], notes: ["Could not read src/session/missing.ts: no such file"] },
		} },
		{ type: "tool_execution_end", toolCallId: "gap-read-summary", toolName: "read", result: { content: [{ type: "text", text: summaryOriginal }], details: {
			resolvedPath: summaryResolved, rowPrefixes: false, displayContent: { text: summaryText, startLine: 1 },
			summary: { lines: summaryLines.length, elidedSpans: 2, elidedLines: 12 },
		} } },
		{ type: "tool_execution_end", toolCallId: "gap-read-mismatch", toolName: "read", result: { content: [{ type: "text", text: mismatchedOutput }], details: {
			resolvedPath: mismatchResolved, rowPrefixes: true,
			displayContent: { text: ["export const value = false;", "export const other = 0;"].join("\n"), startLine: 8, lineNumbers: [8, 9] },
		} } },
		{ type: "tool_execution_end", toolCallId: "gap-read-skill", toolName: "read", result: { content: [{ type: "text", text: skill.original }], details: {
			resolvedPath: skill.path, rowPrefixes: false, meta: { source: { type: "internal", value: skill.uri } },
			displayContent: { text: skillText, startLine: 1, lineNumbers: [1, 2, 3] },
		} } },
	]);
	const { snapshot: gapReconnect } = await h.connect("browser-gap-reconnect");
	const proof: Proof = { initial: projectSnapshot(initial), notifications, live, terminal, late, reconnect: projectSnapshot(reconnect), gapReconnect: projectSnapshot(gapReconnect), historyLive, historyTerminal, gapStart, gapEnd, read: { start: readStart, returned: readReturned, requested, resolved, lines, original, notices, summaryPath, summaryResolved, summaryText, mismatchPath, mismatchResolved, mismatchedOutput, targets, targetPath, mixedOutput, skill }, text, imageData, assistantText, thinking, args };
	assert.ok(!JSON.stringify(proof).includes("NEVER-REPLAY-TOKEN"), "Host-projected browser fixture must never contain secret answers");
	const retainedDir = process.env.OMP_EVENT_BROWSER_PROOF_DIR;
	const dir = retainedDir ? path.resolve(retainedDir) : fs.mkdtempSync(path.join(os.tmpdir(), "omp-host-browser-proof-"));
	fs.mkdirSync(dir, { recursive: true });
	if (!retainedDir) t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const { build } = createRequire(import.meta.url)("esbuild") as typeof Esbuild;
	await build({ entryPoints: [path.resolve("src/webview/main.ts")], outfile: path.join(dir, "webview.js"), bundle: true, platform: "browser", target: "es2022", format: "iife", logLevel: "silent" });
	fs.copyFileSync(path.resolve("src/webview/style.css"), path.join(dir, "webview.css"));
	fs.writeFileSync(path.join(dir, "proof.js"), `window.hostProof = ${JSON.stringify(proof).replaceAll("<", "\\u003c")};\n`);
	fs.writeFileSync(path.join(dir, "assertions.js"), `(${browserAssertions.toString()})()\n`);
	const html = [
		"<!doctype html>", '<meta charset="utf-8">', '<link rel="stylesheet" href="webview.css">',
		'<div id="app"></div><div hidden><pre id="test-result">PENDING</pre></div>', "<script>",
		"window.testPosts = []; window.testErrors = []; window.testSavedState = undefined;",
		"window.addEventListener('error', event => window.testErrors.push(event.message));",
		"window.acquireVsCodeApi = () => ({ postMessage(message) { window.testPosts.push(message); }, getState() { return window.testSavedState; }, setState(value) { window.testSavedState = value; } });",
		"window.testFrames = new Map(); let frameId = 0;",
		"window.requestAnimationFrame = callback => { const id = ++frameId; window.testFrames.set(id, callback); return id; };",
		"window.cancelAnimationFrame = id => window.testFrames.delete(id);", "</script>",
		'<script src="proof.js"></script>', '<script src="webview.js"></script>', '<script src="assertions.js"></script>', "",
	].join("\n");
	const page = path.join(dir, "index.html");
	fs.writeFileSync(page, html);
	if (retainedDir) t.diagnostic(`Interactive proof page: ${pathToFileURL(page).href}`);
	const screenshot = process.env.OMP_EVENT_BROWSER_SCREENSHOT;
	const encoded = await readBrowserResult(executable, pathToFileURL(page).href, path.join(dir, "chromium-profile"), "#test-result", {
		args: ["--window-size=1280,1000"], timeout: 90_000, screenshot: screenshot ? path.resolve(screenshot) : undefined,
	});
	const results = JSON.parse(decodeURIComponent(encoded)) as Array<{ name: string; error?: string }>;
	assert.equal(results.length, 8, "All named browser integration scenarios must run");
	for (const result of results) await t.test(result.name, () => assert.equal(result.error, undefined, result.error));
});
