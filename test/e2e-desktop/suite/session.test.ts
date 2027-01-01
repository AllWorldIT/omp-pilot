// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Runs inside a local desktop VS Code extension host (Electron), with omp.path → test/fake-omp.mjs.
import * as assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { gzipSync } from "node:zlib";
import * as vscode from "vscode";
import { gitOk } from "../../../src/ext/worktree-git";
import { ReviewJournal } from "../../../src/host/review-journal";
import { HOST_PROTOCOL_VERSION, type OmpFrame, type SessionMeta, sessionDir } from "../../../src/shared/protocol";
import { queueSummary, readQueueFile } from "../../../src/shared/queue";
import { privateSocketDir } from "../../../src/shared/server-protocol";
import { recordedRestorePlatformSupported } from "../../../src/shared/review-platform";
import { queueFilePath } from "../../../src/shared/stopped-queue";
import { TRANSCRIPT_PAGE_SIZE } from "../../../src/shared/transcript-page";
import { cornerRollFirstFrame } from "../../../src/webview/spinner";
import { type ChatProbe, DevTools } from "./history-probe";
import { readSessionLifecycle, resumeStoppedSession, seededSessionReady, windowHostIdle } from "./session-lifecycle";
import { HostClient, ancestors, env, hostPids, joinEditorGroups, pidAlive, procStat, readChanges, readMeta, readQueue, sessionIds, stopFixtureSession, waitFor } from "./util";
import { type SessionPrompts, Workbench } from "./workbench";

const EXTENSION_ID = "allworldit.omp-pilot";
const workspace = env("OMP_E2E_WORKSPACE");
const stateFile = env("OMP_E2E_STATE");
const fakeLog = env("FAKE_OMP_LOG");
const writeHello = "write hello.txt hi";
const existingFile = path.join(workspace, "existing.txt");
const stopPicker = "Stop which session?";

// Native v19 gzip blob keys (base-36 byte length and Bun.hash), fixed for this fixture.
const reviewBefore = "heading\none old\none returned\nseparator one\ntwo old\nseparator two\nthree old\nfooter\n";
const reviewAfter = "heading\none new\nseparator one\ntwo new\nseparator two\nthree new\nfooter\n";

function writeNativeReviewFixture(sessionFile: string, file: string): void {
	const artifacts = sessionFile.slice(0, -".jsonl".length);
	const before = "2a-36co5z6ntc5eq";
	const after = "1x-1xf15ir3vaocy";
	fs.mkdirSync(path.join(artifacts, "blobs"), { recursive: true });
	fs.writeFileSync(path.join(artifacts, "blobs", before), gzipSync(reviewBefore));
	fs.writeFileSync(path.join(artifacts, "blobs", after), gzipSync(reviewAfter));
	fs.writeFileSync(file, reviewAfter, { flag: "wx" });
	const pending = path.join(artifacts, "changes.pending");
	fs.writeFileSync(pending, `${JSON.stringify({ type: "change", path: file, before, after, tool: "edit", agent: "root", at: Date.now() })}\n`);
	fs.renameSync(pending, path.join(artifacts, "changes.jsonl"));
}

async function assertActiveSnapshotDiff(workbench: Workbench, file: string, title: string, expected: [string, string], labels: [string, string], open: () => Promise<void>): Promise<void> {
	const filePath = vscode.Uri.file(file).path;
	// An earlier comparison can still be selected when a picker closes. Require the new snapshot pair.
	const previous = new Set<string>();
	for (const group of vscode.window.tabGroups.all) {
		for (const { input } of group.tabs) {
			if (!(input instanceof vscode.TabInputTextDiff) || input.modified.path !== filePath) continue;
			previous.add(input.original.toString());
			previous.add(input.modified.toString());
		}
	}
	await open();
	const diff = await waitFor(`focused native diff ${title}`, async () => {
		// The extension-host tab group can still point to the chat split despite native editor focus.
		const current = await workbench.focusedNativeDiff();
		if (current?.title === title && !previous.has(current.original) && !previous.has(current.modified) &&
			vscode.window.activeTextEditor?.document.uri.toString() === current.modified) return current;
	});
	const sides = [vscode.Uri.parse(diff.original), vscode.Uri.parse(diff.modified)];
	for (const [index, uri] of sides.entries()) {
		assert.equal(uri.scheme, "omp-pilot-snapshot");
		assert.equal(uri.path, filePath);
		assert.equal(new URLSearchParams(uri.query).get("l"), labels[index]);
		assert.equal((await vscode.workspace.openTextDocument(uri)).getText(), expected[index]);
	}
}

function reviewFailureState(id: string | undefined, file: string | undefined) {
	const meta = id ? readMeta(id) : undefined;
	const entry = id && file && meta ? new ReviewJournal(sessionDir(id), meta.cwd).update().entries.find(item => item.path === file) : undefined;
	const editor = vscode.window.activeTextEditor;
	return {
		window: vscode.window.state,
		activeEditor: editor && { uri: editor.document.uri.toString(), viewColumn: editor.viewColumn, dirty: editor.document.isDirty },
		tabGroups: vscode.window.tabGroups.all.map(group => ({
			viewColumn: group.viewColumn,
			active: group.isActive,
			tabs: group.tabs.map(tab => ({
				label: tab.label, active: tab.isActive, input: tab.input?.constructor.name,
				original: tab.input instanceof vscode.TabInputTextDiff ? tab.input.original.toString() : undefined,
				modified: tab.input instanceof vscode.TabInputTextDiff ? tab.input.modified.toString() : undefined,
			})),
		})),
		session: meta && { id, title: meta.title, status: meta.status, cwd: meta.cwd, reviewRestore: meta.reviewRestore },
		reviewRecord: entry && { id: entry.id, path: entry.path, available: entry.available, reviewed: entry.reviewed, reviewedHunks: entry.reviewedHunks },
	};
}

/** The session host must not be a descendant of this (extension host) process and must lead its own session. */
function assertDetached(pid: number): void {
	const st = procStat(pid);
	assert.ok(st, `no process ${pid} for the host`);
	assert.notEqual(st.ppid, process.pid, "host's parent is the extension host");
	const chain = ancestors(pid);
	assert.ok(!chain.includes(process.pid), `extension host ${process.pid} is an ancestor of host ${pid}: ${chain.join(" → ")}`);
	assert.ok(st.sessionLeader, "host is not a session leader (not setsid'd)");
}

function fakeArgv(pid: number): string[] {
	for (const line of fs.readFileSync(fakeLog, "utf8").split("\n")) {
		if (!line) continue;
		const entry = JSON.parse(line) as { kind: string; pid: number; argv?: string[] };
		if (entry.kind === "argv" && entry.pid === pid) return entry.argv ?? [];
	}
	return [];
}

function fakeUiResponses(...ids: string[]): unknown[] {
	return fs.readFileSync(fakeLog, "utf8").split("\n").filter(Boolean).flatMap(line => {
		const entry: unknown = JSON.parse(line);
		if (!entry || typeof entry !== "object" || !("cmd" in entry)) return [];
		const cmd = entry.cmd;
		return cmd && typeof cmd === "object" && "type" in cmd && cmd.type === "extension_ui_response"
			&& "id" in cmd && typeof cmd.id === "string" && ids.includes(cmd.id) ? [cmd] : [];
	});
}

/** Runs `ompPilot.tasks.add` with the input box answered by `text`; returns the options it was shown with. */
async function addTask(arg: unknown, text: string): Promise<vscode.InputBoxOptions | undefined> {
	const win = vscode.window as unknown as Record<string, unknown>;
	const original = win.showInputBox;
	let asked: vscode.InputBoxOptions | undefined;
	win.showInputBox = async (options?: vscode.InputBoxOptions) => {
		asked = options;
		return text;
	};
	try {
		await vscode.commands.executeCommand("ompPilot.tasks.add", arg);
	} finally {
		win.showInputBox = original;
	}
	return asked;
}

/** "title:status" per task, in queue order. */
function queueState(id: string): string | undefined {
	return readQueue(id)
		?.tasks.map(t => `${t.title}:${t.status}`)
		.join(",");
}

async function promptFileChange(client: HostClient, message: string, file: string): Promise<void> {
	client.send({ t: "rpc", cmd: { id: `change-${path.basename(file)}`, type: "prompt", message } });
	await client.next(`captured change for ${file}`, frame => frame.t === "change" && frame.change.files.some(change => change.path === file));
	await client.next("file change turn settled", frame => frame.t === "event" && frame.ev.type === "session_settled");
}

async function stopAndClose(id: string, client?: HostClient): Promise<void> {
	try {
		await stopFixtureSession(id, client);
	} finally {
		client?.close();
	}
}

function windowSession(id: string) {
	return readSessionLifecycle(id, fs.readFileSync(env("OMP_E2E_PILOT_LOG"), "utf8"));
}

async function waitForIdleWindowHost(meta: SessionMeta): Promise<void> {
	await waitFor(`extension connection to idle host ${meta.pid} for ${meta.id}`, () => windowHostIdle(meta, windowSession(meta.id)));
}

interface SessionStep {
	operation: string;
	pending?: PromiseLike<unknown>;
}

async function waitForCommand(name: string, pending: PromiseLike<unknown>, timeoutMs: number): Promise<void> {
	// The native workbench runs in a separate process. This watchdog never delays a completed command.
	const { promise, reject } = Promise.withResolvers<never>();
	const timer = setTimeout(() => reject(new Error(`${name} still pending after ${timeoutMs} ms`)), timeoutMs);
	try {
		await Promise.race([pending, promise]);
	} finally {
		clearTimeout(timer);
	}
}

async function cancelUnexpectedStop(workbench: Workbench, prompts: SessionPrompts, title: string, pending: PromiseLike<unknown>): Promise<void> {
	const messages = [`"${title}" is working. Stop it?`, `"${title}" is waiting. Stop it?`, `Stop "${title}"?`];
	const message = messages.find(text => prompts.dialogs.some(dialog => dialog.message.includes(text)
		&& dialog.buttons.includes("Stop") && dialog.buttons.includes("Cancel")));
	if (message) {
		// Recheck the owning dialog at click time. Never confirm Stop or send Escape to an unrelated control.
		await workbench.confirm("Cancel", message);
	} else {
		const [picker] = prompts.pickers;
		if (prompts.dialogs.length || prompts.pickers.length !== 1 || !picker.placeholder.endsWith(stopPicker)) return;
		if (!picker.choices.includes(title) && !picker.choices.includes(`${cornerRollFirstFrame} ${title}`)) return;
		await waitForCommand("close Stop picker", vscode.commands.executeCommand("workbench.action.closeQuickOpen"), 3_000);
	}
	await waitForCommand("cancel Stop Session", pending, 3_000);
}

async function reportSessionFailure(id: string | undefined, step: SessionStep): Promise<void> {
	const meta = id ? readMeta(id) : undefined;
	const inspect = (read: () => unknown) => {
		try { return read(); } catch (error) { return { error: String(error) }; }
	};
	const state = {
		operation: step.operation, commandPending: !!step.pending, id, hostPid: meta?.pid, ompPid: meta?.ompPid,
		liveHosts: id && inspect(() => hostPids(id)), persistedStatus: meta?.status, changedFiles: meta?.changedFiles,
		observed: id && inspect(() => windowSession(id)), queue: id && inspect(() => queueSummary(readQueueFile(queueFilePath(id)))),
	};
	let workbench: Workbench | undefined;
	let prompts: SessionPrompts | undefined;
	let promptError: string | undefined;
	try {
		try {
			workbench = await Workbench.forDiagnostics();
			prompts = await workbench.sessionPrompts();
		} catch (error) {
			promptError = String(error);
		}
		// The launcher relays this file to CI and retains it in the failure artifact.
		try {
			fs.appendFileSync(env("OMP_E2E_PROGRESS"), `Desktop tests: session failure ${JSON.stringify({ ...state, prompts, promptError })}\n`);
		} finally {
			if (workbench && prompts && meta && step.operation === "ompPilot.stopSession" && step.pending) {
				await cancelUnexpectedStop(workbench, prompts, meta.title, step.pending);
			}
		}
	} finally {
		workbench?.close();
	}
}

describe("OMP Pilot — local desktop extension host", () => {
	let owned: { sessions: Set<string>; tabs: Set<vscode.Tab>; id?: string; directory?: string } | undefined;
	let activeStep: SessionStep | undefined;
	let survivorId: string | undefined;
	let preexistingSessions: Set<string>;

	before(async function () {
		preexistingSessions = new Set(sessionIds());
		const ext = vscode.extensions.getExtension(EXTENSION_ID);
		assert.ok(ext, `${EXTENSION_ID} not loaded`);
		await ext.activate();
	});

	async function startOwnedSession({ isolateFiles = false } = {}): Promise<SessionMeta> {
		const fixture: NonNullable<typeof owned> = owned = {
			sessions: new Set(sessionIds()), tabs: new Set(vscode.window.tabGroups.all.flatMap(group => group.tabs)),
		};
		const cwd = isolateFiles ? (fixture.directory = fs.mkdtempSync(path.join(workspace, "session-files-"))) : workspace;
		if (isolateFiles) fs.writeFileSync(path.join(cwd, "existing.txt"), ["original line", ""].join("\n"));
		const step = activeStep;
		const launch = vscode.commands.executeCommand("ompPilot.newSession", cwd);
		if (step) step.pending = launch;
		await waitForCommand("ompPilot.newSession", launch, 20_000);
		if (step) {
			step.pending = undefined;
			step.operation = "new session metadata and permissions";
		}
		const id = fixture.id = await waitFor("new owned session", () => sessionIds().find(id => !fixture.sessions.has(id)));
		return waitFor("owned session ready", () => {
			const meta = readMeta(id);
			return meta?.status === "idle" && meta.permissionState?.status === "ready" ? meta : undefined;
		});
	}

	async function startChangedSession(): Promise<SessionMeta> {
		const meta = await startOwnedSession({ isolateFiles: true });
		const { client } = await HostClient.connect(meta.socket, "e2e-changed-session");
		try {
			await promptFileChange(client, writeHello, path.join(meta.cwd, "hello.txt"));
			await promptFileChange(client, "edit existing.txt original => changed", path.join(meta.cwd, "existing.txt"));
			await waitFor("owned session records both file changes", () => readMeta(meta.id)?.changedFiles === 2);
			return meta;
		} finally {
			client.close();
		}
	}

	afterEach(async function () {
		const fixture = owned;
		const step = activeStep;
		owned = undefined;
		activeStep = undefined;
		const id = fixture && (fixture.id ?? sessionIds().find(id => !fixture.sessions.has(id)));
		// A Mocha timeout enters this hook while the original command can still be awaiting a dialog.
		if (this.currentTest?.state === "failed" && (fixture || step)) {
			await reportSessionFailure(id, step ?? { operation: this.currentTest.title }).catch((error: unknown) => {
				console.error("Failed to collect session diagnostics", error);
			});
		}
		if (!fixture) return;
		try {
			if (id && id !== survivorId) {
				// A stopped task fixture must not be relaunched by its armed queue.
				const queue = readQueue(id);
				if (queue?.autoRun || queue?.startAt !== undefined) await vscode.commands.executeCommand("ompPilot.tasks.pause", id);
				const meta = readMeta(id);
				await stopFixtureSession(id);
				await waitFor("owned session host and OMP exited", () => {
					const current = readMeta(id);
					return !pidAlive(current?.pid ?? meta?.pid) && !pidAlive(current?.ompPid ?? meta?.ompPid) && hostPids(id).length === 0;
				}, 15_000);
				if (this.currentTest?.state === "passed") assert.equal(readMeta(id)?.status, "stopped", "owned session did not persist its final status");
			}
		} finally {
			try {
				const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab => !fixture.tabs.has(tab));
				if (tabs.length) await vscode.window.tabGroups.close(tabs);
			} finally {
				if (fixture.directory) fs.rmSync(fixture.directory, { recursive: true, force: true });
			}
		}
		if (id && id !== survivorId) {
			fs.rmSync(sessionDir(id), { recursive: true, force: true });
			await vscode.commands.executeCommand("ompPilot.refresh");
		}
	});

	it("activates in a local Electron extension host", () => {
		const ext = vscode.extensions.getExtension(EXTENSION_ID);
		assert.ok(ext?.isActive);
		assert.equal(vscode.env.remoteName, undefined, "expected a local (non-remote) window");
		// Local window: extensions run where the UI runs, regardless of the manifest's "workspace" kind.
		assert.equal(ext.extensionKind, vscode.ExtensionKind.UI);
		assert.ok(process.versions.electron, "extension host is not Electron");
		assert.equal(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath, workspace);
		assert.ok(vscode.workspace.getConfiguration("ompPilot").get<string>("path")?.endsWith("fake-omp.mjs"));
	});

	it("registers every contributed command", async () => {
		const ext = vscode.extensions.getExtension(EXTENSION_ID);
		const contributed = (ext?.packageJSON.contributes.commands as { command: string }[]).map(c => c.command);
		for (const c of [
			"ompPilot.newSession",
			"ompPilot.openSession",
			"ompPilot.stopSession",
			"ompPilot.resumeSession",
			"ompPilot.reviewChanges",
			"ompPilot.addToChat",
			"ompPilot.reviewRecordedChanges",
			"ompPilot.openInSidebar",
			"ompPilot.scm.review",
			"ompPilot.tasks.add",
			"ompPilot.tasks.start",
			"ompPilot.tasks.pause",
			"ompPilot.tasks.markDone",
			"ompPilot.tasks.markPending",
			"ompPilot.tasks.skip",
			"ompPilot.tasks.moveUp",
			"ompPilot.tasks.moveDown",
			"ompPilot.tasks.delete",
		]) {
			assert.ok(contributed.includes(c), `${c} not contributed`);
		}
		const registered = new Set(await vscode.commands.getCommands(true));
		for (const c of ["ompPilot.startProtocolCapture", "ompPilot.stopProtocolCapture", "ompPilot.exportHtml", "ompPilot.importClaude", "ompPilot.importCodex"]) {
			assert.ok(!contributed.includes(c), `${c} is still contributed`);
			assert.ok(!registered.has(c), `${c} is still registered`);
		}
		const missing = contributed.filter(c => !registered.has(c));
		assert.deepEqual(missing, [], `contributed but not registered: ${missing.join(", ")}`);
	});


	it("keeps sidebar attention and the last interacted-with chat separate", async function () {
		this.timeout(75_000);
		await joinEditorGroups();
		const liveEditor = await startOwnedSession();
		const previous = new Set(sessionIds());
		const title = "Sidebar attention fixture";
		const config = vscode.workspace.getConfiguration("ompPilot");
		const target = vscode.ConfigurationTarget.Workspace;
		const originalLocation = config.inspect<string>("chatLocation")?.workspaceValue;
		const originalGrouping = config.inspect<string>("groupBy")?.workspaceValue;
		const directory = fs.mkdtempSync(path.join(workspace, "sidebar-focus-"));
		const file = path.join(directory, "source.txt");
		const source = "source editor keeps typing";
		fs.writeFileSync(file, [source].join("\n"));
		const sidebar = await Workbench.connect(title);
		const editor = await Workbench.connect(liveEditor.title);
		let sideId: string | undefined;
		let client: HostClient | undefined;
		const resultsBadge = '.activitybar .badge[aria-label^="OMP Pilot"][aria-label*="1 with new results"]';
		let scenarioPassed = false;
		try {
			await config.update("chatLocation", "sidebar", target);
			await config.update("groupBy", "none", target);
			await vscode.commands.executeCommand("ompPilot.newSession", workspace);
			const session = sideId = await waitFor("new sidebar session", () => sessionIds().find(id => !previous.has(id)));
			const sideMeta = await waitFor("sidebar session ready", () => {
				const meta = readMeta(session);
				return meta?.status === "idle" && meta.permissionState?.status === "ready" ? meta : undefined;
			});
			const { client: observer } = await HostClient.connect(sideMeta.socket, "e2e-sidebar-attention");
			client = observer;
			observer.send({ t: "rename", title });
			await observer.next("named sidebar session", msg => msg.t === "meta" && msg.meta.title === title);
			const layout = '.part.sidebar .pane-header';
			await sidebar.waitForNativeControl(`${layout} h3.title`, "Chat");
			await sidebar.withRoomForSidebarView("Chat", async () => {
				await sidebar.waitForRootActivity("ready");
				await editor.waitForRootActivity("ready");
				for (const [iteration, chat] of [editor, sidebar, editor, sidebar].entries()) {
					const surface = chat === editor ? "editor chat" : "sidebar chat";
					const step = `${surface}, focus loop iteration ${iteration + 1}`;
					await chat.activateChatControl("vscode-textarea.input", "Message omp");
					await chat.waitForComposerFocus(`${step}: after pointer activation`);
					await chat.waitForWebview("move focus from the composer into this conversation", `
						const transcript = doc.querySelector('.transcript');
						transcript.focus();
						return doc.hasFocus() && doc.activeElement === transcript;
					`, true);
					await chat.pressPilotShortcut("o");
					await chat.waitForComposerFocus(`${step}: after Ctrl+Alt+O from the transcript`);
				}

				// Forgetting the last-used sidebar would now make Focus Chat choose the editor default.
				await config.update("chatLocation", "editor", target);
				const position = new vscode.Position(0, source.length);
				const tab = await vscode.window.showTextDocument(vscode.Uri.file(file), {
					viewColumn: vscode.ViewColumn.Two, selection: new vscode.Range(position, position), preview: false,
				});
				const since = Date.now();
				// Reload the visible webviews without opening or focusing them again.
				await vscode.commands.executeCommand("workbench.action.webview.reloadWebviewAction");
				const initialized = `const perf = doc.defaultView.performance;
					return perf.timeOrigin >= ${since} && perf.getEntriesByName('omp-pilot:webview:init').length > 0;`;
				await sidebar.waitForWebview("passive sidebar reinitialization while the source editor is active", initialized, true);
				await editor.waitForWebview("passive editor chat reinitialization beside the source editor", initialized, true);
				await sidebar.insertText(" here");
				try {
					await waitFor("source editor receives the keystrokes after passive chat init", () => tab.document.getText() === `${source} here`, 5_000);
				} finally {
					if (tab.document.isDirty) await tab.document.save();
				}
				// Reloading the visible editor chat must not supplant the sidebar’s last actual use.
				await sidebar.pressPilotShortcut("o");
				await sidebar.waitForComposerFocus("sidebar chat: after Ctrl+Alt+O following passive reload and source typing");
				assert.ok(!vscode.window.tabGroups.all.flatMap(group => group.tabs).some(tab => tab.label === title && tab.input instanceof vscode.TabInputWebview),
					"Focus Chat must return to the last-used sidebar rather than opening its session in the editor");
			});

			const log = env("OMP_E2E_PILOT_LOG");
			const completed = async (label: string, matchingVisible = false) => {
				const start = fs.readFileSync(log, "utf8").split("\n").length - 1;
				const lines = () => fs.readFileSync(log, "utf8").split("\n").slice(start).filter(line => line.includes(`[lifecycle] [${session}] window `));
				observer.send({ t: "rpc", cmd: { id: label, type: "prompt", message: label, testHoldAdmission: true } });
				observer.send({ t: "rpc", cmd: { id: `start-${label}`, type: "get_test_emit", frames: [{ type: "agent_start" }] } });
				await waitFor(`${label}: the window observed the working session`, () => lines().some(line => line.includes("->working")));
				if (matchingVisible) await sidebar.waitForRootActivity("working");
				observer.send({ t: "rpc", cmd: { id: `release-${label}`, type: "get_test_release_prompt" } });
				await waitFor(`${label}: the window observed completion`, () => lines().some(line => line.includes("working->idle")));
				if (matchingVisible) await sidebar.waitForRootActivity("ready");
				return lines();
			};
			await waitFor("desktop window is focused", () => vscode.window.state.focused);
			await sidebar.withRoomForSidebarView("Chat", async () => {
				await sidebar.waitForRootActivity("ready");
				await sidebar.prepareNotification();
				const lines = await completed("sidebar-visible", true);
				assert.ok(!lines.some(line => line.includes("notification=finished")), "visible Sidebar Chat must not raise a completion toast");
			});
			await vscode.commands.executeCommand("ompPilot.sessions.focus");
			await sidebar.waitForSessionUnread(title, false);
			const notification = `omp finished: ${title}`;
			await sidebar.waitForNativeControl(".notification-toast-container .notification-list-item-message", notification, false);
			await sidebar.waitForNativeControl(resultsBadge, "1", false);

			const sidebarTitle = `${layout}[aria-expanded="true"] h3.title + .description`;
			await vscode.commands.executeCommand("ompPilot.openInSidebar", liveEditor.id);
			await sidebar.waitForNativeControl(sidebarTitle, liveEditor.title);
			await sidebar.prepareNotification();
			await completed("sidebar-showing-a-different-session");
			await sidebar.waitForNativeControl(sidebarTitle, liveEditor.title);
			await sidebar.waitForToast(notification);
			await sidebar.waitForSessionUnread(title, true);
			await sidebar.waitForNativeControl(resultsBadge, "1");
			await vscode.commands.executeCommand("ompPilot.openInSidebar", session);
			await sidebar.waitForNativeControl(sidebarTitle, title);
			await sidebar.waitForSessionUnread(title, false);

			await sidebar.useNativeControl(`${layout}[aria-expanded="true"] h3.title`, "Chat");
			await sidebar.waitForNativeControl(`${layout}[aria-expanded="false"] h3.title`, "Chat");
			await sidebar.prepareNotification();
			await sidebar.waitForNativeControl(".notification-toast-container .notification-list-item-message", notification, false);
			await completed("sidebar-hidden");
			await sidebar.waitForToast(notification);
			await sidebar.waitForSessionUnread(title, true);
			await sidebar.waitForNativeControl(resultsBadge, "1");
			await vscode.commands.executeCommand("ompPilot.openInSidebar", session);
			await sidebar.withRoomForSidebarView("Chat", () => sidebar.chooseChatSessionAction("Close session"));
			await sidebar.waitForNativeControl(sidebarTitle, title, false);
			await sidebar.waitForNativeControl(resultsBadge, "1", false);
			scenarioPassed = true;
		} finally {
			const session = sideId ?? sessionIds().find(id => !previous.has(id));
			try {
				if (session) {
					await stopAndClose(session, client);
					await waitFor("sidebar fixture processes exited", () => {
						const m = readMeta(session);
						return m?.status === "stopped" && !pidAlive(m.pid) && !pidAlive(m.ompPid);
					});
					fs.rmSync(sessionDir(session), { recursive: true, force: true });
					await vscode.commands.executeCommand("ompPilot.refresh");
					assert.ok(!readMeta(session), "sidebar fixture not removed");
				}
			} catch (error) {
				if (scenarioPassed) throw error;
				console.error("Failed to clean up the sidebar attention fixture:", error);
			} finally {
				const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab => tab.input instanceof vscode.TabInputText && tab.input.uri.fsPath === file);
				if (tabs.length) await vscode.window.tabGroups.close(tabs);
				await config.update("chatLocation", originalLocation, target);
				await config.update("groupBy", originalGrouping, target);
				fs.rmSync(directory, { recursive: true, force: true });
				sidebar.close();
				editor.close();
			}
		}
	});

	it("logs OMP traffic at inherited and direct Trace while retaining Info tool registration", async function () {
		this.timeout(90_000);
		const logPath = env("OMP_E2E_PILOT_LOG");
		const logLines = () => fs.readFileSync(logPath, "utf8").split(/\r?\n/);
		const trace = (sessionId: string, lines = logLines()) => {
			const prefix = `[trace] [${sessionId}] `;
			return lines.flatMap((line, lineIndex) => {
				const index = line.indexOf(prefix);
				if (index < 0) return [];
				const match = /^(send|recv) (\{.*\})$/u.exec(line.slice(index + prefix.length));
				return match ? [{ direction: match[1], frame: JSON.parse(match[2]) as OmpFrame, lineIndex }] : [];
			});
		};
		const sessions = new Map<string, vscode.Tab | undefined>();
		const launch = async () => {
			const before = new Set(sessionIds());
			const tabs = new Set(vscode.window.tabGroups.all.flatMap(group => group.tabs));
			await vscode.commands.executeCommand("ompPilot.newSession", workspace);
			const session = await waitFor("new Trace test session", () => sessionIds().find(id => !before.has(id)));
			sessions.set(session, undefined);
			const tab = await waitFor("new Trace test chat", () => vscode.window.tabGroups.all.flatMap(group => group.tabs).find(t =>
				!tabs.has(t) && t.input instanceof vscode.TabInputWebview && t.input.viewType.endsWith("ompPilot.chat")));
			sessions.set(session, tab);
			return waitFor("idle session with acknowledged permissions", () => {
				const current = readMeta(session);
				return current?.status === "idle" && current.permissionState?.status === "ready" ? current : undefined;
			});
		};
		const workbench = await Workbench.connect();
		let observer: HostClient | undefined;
		const pickerEditor = vscode.Uri.file(existingFile);
		const pickerEditorTabs = () => vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab =>
			tab.input instanceof vscode.TabInputText && tab.input.uri.fsPath === pickerEditor.fsPath);
		const originalEditorTabs = new Set(pickerEditorTabs());
		const setLogLevel = async (level: "Trace" | "Info", channel?: "OMP Pilot") => {
			await vscode.window.showTextDocument(pickerEditor, { preview: false });
			const selection = vscode.commands.executeCommand("workbench.action.setLogLevel");
			// Both stages offer log levels. Accept only in the picker for the intended scope.
			if (channel) await workbench.pickByPlaceholder("Set Log Level", channel, true);
			await workbench.pickByPlaceholder(channel ? `${channel}: Select log level` : "Set Log Level", level, true);
			await selection;
			if (!channel) await waitFor(`window log level ${level}`, () => vscode.env.logLevel === vscode.LogLevel[level]);
		};
		try {
			const meta = await launch();
			const { client } = await HostClient.connect(meta.socket, "e2e-tool-registration");
			observer = client;
			const emitToolChange = (id: string, message: string) => client.send({
				t: "rpc", cmd: { id, type: "test_emit", frames: [{ type: "notice", source: "toolCommands", level: "info", message }] },
			});
			const toolTraffic = (message: string, lines?: string[]) => trace(meta.id, lines).filter(({ frame }) =>
				(frame.type === "notice" && frame.message === message) ||
				(frame.type === "test_emit" && Array.isArray(frame.frames) && JSON.stringify(frame.frames).includes(JSON.stringify(message))));
			const registrationOutput = async (id: string, names: string, info: string) => {
				const message = `Tool commands: added ${names}`;
				emitToolChange(id, message);
				// The Info line follows both raw frames on the same log, if captured.
				const lines = await waitFor(`OMP Pilot Info output: ${info}`, () => {
					const lines = logLines();
					return lines.some(line => line.includes(`[info] [${meta.id}] `) && line.endsWith(` ${info}`)) ? lines : undefined;
				});
				return { message, directions: toolTraffic(message, lines).map(({ direction }) => direction) };
			};
			const checkRegistration = async (id: string, names: string, info: string, captured: boolean) => {
				const { message, directions } = await registrationOutput(id, names, info);
				assert.deepEqual(directions, captured ? ["send", "recv"] : [], message);
				return message;
			};
			let probeSequence = 0;
			const waitForCapture = async (enabled: boolean) => {
				// Picker completion does not fence the extension's channel update or the host's
				// subscription on a different socket. Use fresh probes, not the test registrations.
				await waitFor(`OMP Pilot Trace ${enabled ? "enabled" : "disabled"}`, async () => {
					const probe = ++probeSequence;
					const { directions } = await registrationOutput(`trace-probe-${probe}`, `mcp__vscode_trace_probe_${probe}`, `1 VS Code tool added: VS Code trace probe ${probe}`);
					return directions.join(",") === (enabled ? "send,recv" : "");
				});
			};
			await workbench.waitForQuietToolRegistration();
			const beforeTrace = await checkRegistration("before-trace", "mcp__vscode_diagnostics", "1 VS Code tool added: Show diagnostics", false);

			await setLogLevel("Trace"); // The OMP Pilot channel inherits the window's level.
			await waitForCapture(true);
			const launched = await launch();
			// Identify the first get_state on OMP's stdin, not a later request from the opened chat.
			const startupRequest = fs.readFileSync(fakeLog, "utf8").split("\n").filter(Boolean)
				.map(line => JSON.parse(line) as { kind: string; pid: number; cmd?: OmpFrame })
				.find(entry => entry.kind === "cmd" && entry.pid === launched.ompPid && entry.cmd?.type === "get_state")?.cmd;
			assert.ok(startupRequest && typeof startupRequest.id === "string", "OMP did not receive a startup get_state call");
			const startup = await waitFor("startup get_state response in OMP Pilot Trace", () => {
				const lines = logLines();
				const traffic = trace(launched.id, lines);
				const response = traffic.find(({ direction, frame }) => direction === "recv" && frame.type === "response" &&
					frame.command === "get_state" && frame.id === startupRequest.id && frame.success === true);
				return response && { lines, traffic, response };
			});
			const ready = startup.traffic.filter(({ direction, frame }) => direction === "recv" && frame.type === "ready");
			const sent = startup.traffic.filter(({ direction, frame }) => direction === "send" && frame.type === "get_state" && frame.id === startupRequest.id);
			const snapshot = startup.lines.findIndex(line => line.includes(`[trace] [${launched.id}] Snapshot parsed in `));
			assert.equal(ready.length, 1);
			assert.deepEqual(sent.map(({ frame }) => frame), [startupRequest]);
			assert.ok(snapshot >= 0 && snapshot < ready[0].lineIndex, "startup trace must follow the snapshot");
			assert.ok(ready[0].lineIndex < sent[0].lineIndex && sent[0].lineIndex < startup.response.lineIndex, "startup call and response must be ordered");
			await checkRegistration("inherited-trace", "mcp__vscode_implementations", "1 VS Code tool added: Find implementations", true);
			assert.ok(!trace(meta.id).some(({ frame }) => frame.type === "ready"), "enabling Trace on an existing session must not replay startup");

			await setLogLevel("Info", "OMP Pilot"); // Direct Info overrides window Trace.
			await waitForCapture(false);
			assert.equal(vscode.env.logLevel, vscode.LogLevel.Trace, "direct Info must not change the window log level");
			const whileDisabled = await checkRegistration("trace-disabled", "mcp__vscode_hover", "1 VS Code tool added: Show hover information", false);
			await setLogLevel("Info");
			await setLogLevel("Trace", "OMP Pilot");
			await waitForCapture(true);
			assert.equal(vscode.env.logLevel, vscode.LogLevel.Info, "direct Trace must not change the window log level");
			await checkRegistration("direct-trace", "mcp__vscode_signature_help", "1 VS Code tool added: Show signature help", true);
			assert.deepEqual(toolTraffic(beforeTrace), [], "Trace must not backfill traffic from before it was enabled");
			assert.deepEqual(toolTraffic(whileDisabled), [], "Trace must not backfill traffic from when it was disabled");

			await vscode.commands.executeCommand("ompPilot.openSession", meta.id);
			await workbench.waitForQuietToolRegistration();
			emitToolChange("mixed-registration", "Tool commands: added mcp__vscode_references, mcp__example_status");
			await workbench.expandToolRegistration();
		} finally {
			observer?.close();
			try {
				for (const [id, tab] of sessions) {
					if (tab) await vscode.window.tabGroups.close(tab);
					await stopFixtureSession(id);
					await waitFor("Trace test session host and OMP exited", () => {
						const current = readMeta(id);
						return current?.status === "stopped" && !pidAlive(current.pid) && !pidAlive(current.ompPid);
					}, 15_000);
				}
				if (vscode.env.logLevel !== vscode.LogLevel.Info) await setLogLevel("Info");
				await setLogLevel("Info", "OMP Pilot");
				await vscode.commands.executeCommand("workbench.action.closePanel");
			} finally {
				await vscode.window.tabGroups.close(pickerEditorTabs().filter(tab => !originalEditorTabs.has(tab)));
				workbench.close();
			}
		}
	});

	it("runs a prompt over the socket, shows the broad chat Cost separately from /cost, and records the file change", async function () {
		this.timeout(60_000);
		await joinEditorGroups();
		const meta = await startOwnedSession({ isolateFiles: true });
		const { id, cwd } = meta;
		const helloFile = path.join(cwd, "hello.txt");
		const existingFile = path.join(cwd, "existing.txt");
		const { client, snapshot } = await HostClient.connect(meta.socket, "e2e-desktop");
		let workbench: Workbench | undefined;
		try {
			assert.equal(snapshot.meta.id, id);
			assert.equal(snapshot.meta.status, "idle");
			workbench = await Workbench.connect(meta.title);
			await workbench.waitForSessionCost(0);
			// Use a visible per-assistant price for the tool call and final answer; the fixture's default is sub-cent.
			const testAssistantCost = 0.068;
			// A title-side model call is billed in the transcript but excluded from native active-message stats.
			const sideCost = 0.23;
			assert.ok(snapshot.meta.ompSessionFile);
			fs.appendFileSync(snapshot.meta.ompSessionFile, `${JSON.stringify({
				type: "model_usage", purpose: "title", provider: "test", model: "title-model", timestamp: new Date().toISOString(),
				usage: { input: 90, output: 10, totalTokens: 100, cost: { total: sideCost } },
			})}\n`);
			client.send({ t: "rpc", cmd: { id: "p1", type: "prompt", message: writeHello, testAssistantCost } });
			const change = await client.next("change broadcast", m => m.t === "change");
			assert.equal(change.t === "change" && change.change.files[0]?.path, helloFile);
			await waitFor("hello.txt written", () => fs.existsSync(helloFile) && fs.readFileSync(helloFile, "utf8") === "hi\n");
			const nativeCost = 2 * testAssistantCost;
			const estimate = nativeCost + sideCost;
			const settled = await client.next("titled idle session with the broad estimated cost", m => m.t === "meta" && m.meta.title === writeHello && m.meta.status === "idle" && m.meta.cost?.toFixed(4) === estimate.toFixed(4));
			assert.ok(settled.t === "meta");
			// The first prompt changes the title used to identify the editor chat.
			const updatedWorkbench = await Workbench.connect(settled.meta.title);
			workbench.close();
			workbench = updatedWorkbench;
			await workbench.waitForSessionCost(estimate);
			await workbench.showSessionStats();
			await workbench.waitForSessionCost(estimate, nativeCost);

			client.send({ t: "rpc", cmd: { id: "p2", type: "prompt", message: "edit existing.txt original => changed" } });
			await waitFor("existing.txt edited", () => fs.readFileSync(existingFile, "utf8") === "changed line\n");
			await client.next("idle meta after edit", m => m.t === "meta" && m.meta.status === "idle");
		} finally {
			workbench?.close();
			client.close();
		}

		const changes = await waitFor("two changes.jsonl entries", () => {
			const c = readChanges(id);
			return c.length >= 2 ? c : undefined;
		});
		const created = changes.find(c => c.files.some(f => f.path === helloFile));
		assert.ok(created, "no change entry for hello.txt");
		assert.equal(created.toolName, "write");
		assert.deepEqual(
			created.files.map(f => ({ path: f.path, op: f.op, before: f.before })),
			[{ path: helloFile, op: "create", before: null }],
		);
		assert.ok(created.files[0].after && fs.existsSync(path.join(sessionDir(id), "blobs", created.files[0].after)), "after blob missing");
		const edited = changes.find(c => c.files.some(f => f.path === existingFile));
		assert.ok(edited, "no change entry for existing.txt");
		assert.equal(edited.files[0].op, "update");
		const beforeBlob = edited.files[0].before;
		assert.ok(beforeBlob);
		assert.equal(fs.readFileSync(path.join(sessionDir(id), "blobs", beforeBlob), "utf8"), "original line\n");
		await waitFor("meta.changedFiles == 2 and title from first prompt", () => {
			const m = readMeta(id);
			return m?.changedFiles === 2 && m.title === writeHello;
		});
	});

	it("keeps running async task details and recovers a pinned row without child lifecycle", async function () {
		this.timeout(35_000);
		const previous = new Set(sessionIds());
		await vscode.commands.executeCommand("ompPilot.newSession", workspace);
		const session = await waitFor("new async task card session", () => sessionIds().find(id => !previous.has(id)));
		let client: HostClient | undefined;
		let workbench: Workbench | undefined;
		try {
			const meta = await waitFor("async task card session ready", () => {
				const current = readMeta(session);
				return current?.status === "idle" && current.permissionState?.status === "ready" ? current : undefined;
			});
			({ client } = await HostClient.connect(meta.socket, "e2e-async-task-cards"));
			await vscode.commands.executeCommand("ompPilot.openSession", session);
			workbench = await Workbench.connect();
			await workbench.waitForRootActivity("ready");
			const fallback = "DesktopAsyncFallback";
			const detached = "DesktopAsyncDetached";
			const assignment = "Inspect the desktop assignment";
			const call = { toolCallId: "desktop-async-launch", toolName: "task" };
			const taskResult = (status: "pending" | "running", durationMs = 0) => ({ content: [], details: {
				async: { jobId: fallback, state: "running", type: "task" }, results: [], progress: [{ id: fallback, status, durationMs }],
			} });
			const active = { id: detached, detached: true, status: "running", progress: { id: detached, status: "running", durationMs: 9000 }, assignment };
			const running = { type: "tool_execution_update", ...call, partialResult: taskResult("running") };
			const emit = (id: string, frames: OmpFrame[], subagents: unknown[] = []) => client!.send({ t: "rpc", cmd: { type: "get_test_emit", id, frames, subagents } });
			emit("async-cards-pending", [{ type: "tool_execution_start", ...call }, { type: "tool_execution_end", ...call, result: taskResult("pending") }]);
			await workbench.waitForAsyncSubagentCards("pending");
			emit("async-cards-running", [running,
				{ type: "subagent_lifecycle", payload: { id: detached, detached: true, status: "started" } },
				{ type: "subagent_progress", payload: active },
				{ type: "subagent_event", payload: { id: detached, event: { type: "message_end", messageId: "async-detached-prompt", message: { role: "user", timestamp: Date.now(), content: `Complete assignment thoroughly:\n\n${assignment}` } } } },
			], [active]);
			await workbench.waitForAsyncSubagentCards("running");
			emit("async-cards-settled", [
				{ type: "message_end", messageId: "async-fallback-result", message: { role: "custom", customType: "async-result", content: "", details: { jobs: [{ jobId: fallback, agentId: fallback, status: "completed", type: "task" }] } } },
				{ type: "subagent_lifecycle", payload: { id: detached, status: "completed" } },
				{ ...running, partialResult: taskResult("running", 12000) },
			]);
			await workbench.waitForAsyncSubagentCards("settled");
		} finally {
			workbench?.close();
			await stopAndClose(session, client);
			await waitFor("async task card session stopped", () => readMeta(session)?.status === "stopped");
		}
	});

	for (const surface of ["editor", "sidebar"] as const) it(`restores a paged transcript reader anchor and follows the real tail on explicit reopen in the ${surface}`, async function () {
		this.timeout(40_000);
		await joinEditorGroups();
		const title = `Paged follow output regression (${surface})`;
		const count = TRANSCRIPT_PAGE_SIZE * 11;
		const text = (row: number) => `Paged follow output row ${row}.`;
		const tailText = JSON.stringify(text(count));
		const oldestText = JSON.stringify(text(1));
		const readerRow = 251;
		const previous = new Set(sessionIds());
		await vscode.commands.executeCommand("ompPilot.newSession", workspace);
		const session = await waitFor("new follow output session", () => sessionIds().find(id => !previous.has(id)));
		let driver: DevTools | undefined;
		let client: HostClient | undefined;
		try {
			const meta = await waitFor("follow output session ready", () => {
				const current = readMeta(session);
				return current?.status === "idle" && current.permissionState?.status === "ready" ? current : undefined;
			});
			({ client } = await HostClient.connect(meta.socket, "e2e-follow-output"));
			client.send({ t: "rename", title });
			const ui = driver = await DevTools.connect();
			const chat = () => waitFor(`visible chat: ${title}`, () => ui.findChat(title));
			const readyTime = (panel: ChatProbe) => panel.evaluate<number>(`
				const perf = doc.defaultView.performance;
				if (perf.getEntriesByName('omp-pilot:webview:init').length) return perf.timeOrigin;
			`);
			const reload = async (panel: ChatProbe): Promise<ChatProbe> => {
				const prior = await readyTime(panel);
				assert.ok(prior, "Expected an initialized webview before reload");
				await panel.detach();
				await vscode.commands.executeCommand("workbench.action.webview.reloadWebviewAction");
				return waitFor(`replacement webview for ${title}`, async () => {
					const next = await ui.findChat(title);
					if (!next) return;
					const time = await readyTime(next);
					if (time && time !== prior) return next;
					await next.detach();
				});
			};
			const atCurrentTail = (panel: ChatProbe) => panel.evaluate<boolean>(`
				const transcript = doc.querySelector('.transcript');
				const last = Array.from(transcript.querySelectorAll(':scope > .msg')).at(-1);
				return doc.querySelector('.follow-output').ariaPressed === 'true'
					&& transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop <= 1
					&& last?.textContent.includes(${tailText}) && last.getBoundingClientRect().bottom <= transcript.getBoundingClientRect().bottom + 1;
			`);
			interface ReaderViewport { row: number; offset: number; follow: string; fresh: boolean; saved: boolean; mounted: number }
			const viewport = (panel: ChatProbe, extra = "") => panel.evaluate<ReaderViewport>(`
				const transcript = doc.querySelector('.transcript');
				const bounds = transcript.getBoundingClientRect();
				const rows = [...transcript.querySelectorAll(':scope > .msg:not(.transcript-pinned)')];
				const visible = rows.find(row => row.getBoundingClientRect().bottom > bounds.top && row.getBoundingClientRect().top < bounds.bottom);
				const row = Number(/Paged follow output row (\\d+)\\./.exec(visible?.textContent)?.[1]);
				${extra}
				return { row, offset: visible?.getBoundingClientRect().top - bounds.top, follow: doc.querySelector('.follow-output').ariaPressed,
					fresh: !doc.documentElement.dataset.beforeFollowReload && !!doc.defaultView.performance.getEntriesByName('omp-pilot:webview:init').length,
					saved: !!doc.getElementById('_vscodeApiScript')?.textContent.includes('transcriptReader'), mounted: rows.length };
			`);
			const seek = async (panel: ChatProbe, row: number, direction: -1 | 1) => {
				let scroll: { top: number; height: number; extent: number; hit: boolean; rows: string[]; gap: string | null } | undefined;
				await waitFor(`scroll through warmed transcript evidence to row ${row}`, async () => {
					scroll = await panel.evaluate<NonNullable<typeof scroll>>(`
						const transcript = doc.querySelector('.transcript');
						const mounted = [...transcript.querySelectorAll(':scope > .msg:not(.transcript-pinned)')];
						const target = mounted.find(candidate => candidate.textContent.includes(${JSON.stringify(text(row))}));
						transcript.dispatchEvent(new doc.defaultView.WheelEvent('wheel', { deltaY: ${direction} }));
						if (target) {
							transcript.scrollTop += target.getBoundingClientRect().top - transcript.getBoundingClientRect().top + 11;
						} else {
							transcript.scrollTop += ${direction} * transcript.clientHeight * 0.75;
						}
						transcript.dispatchEvent(new doc.defaultView.Event('scroll'));
						return { top: transcript.scrollTop, height: transcript.clientHeight, extent: transcript.scrollHeight, hit: !!target,
							rows: [mounted[0]?.textContent, mounted.at(-1)?.textContent], gap: transcript.querySelector('.earlier-btn')?.textContent ?? null };
					`);
					return scroll?.hit;
				}).catch(error => { throw new Error(`${error.message}; scroll=${JSON.stringify(scroll)}`, { cause: error }); });
				return waitFor(`reader at row ${row} with a bounded DOM`, async () => {
					const current = await viewport(panel);
					return current?.row === row && current.follow === "false" && current.offset < -5 && current.mounted <= 164 ? current : undefined;
				});
			};
			await vscode.commands.executeCommand("ompPilot.openInEditor", session);
			let panel = await chat();
			assert.equal(await panel.evaluate(`return doc.querySelector('.follow-output').ariaPressed;`), "true");
			client.send({ t: "rpc", cmd: { type: "test_emit", id: "paged-follow-output", frames: Array.from({ length: count }, (_, i) => ({
				type: "message_end", messageId: `follow-row-${i + 1}`,
				message: { role: "assistant", content: [{ type: "text", text: text(i + 1) }] },
			})) } });
			await waitFor("new session follows populated output", () => atCurrentTail(panel));
			panel = await reload(panel);

			const exercise = async (command: "ompPilot.openInEditor" | "ompPilot.openInSidebar") => {
				await waitFor(`${command}: latest page loaded`, () => atCurrentTail(panel));
				assert.ok(await panel.evaluate<boolean>(`
					const start = doc.querySelector('.header [aria-label="Jump to start"]');
					if (!start?.checkVisibility() || start.disabled) return false;
					start.click();
					return true;
				`));
				await waitFor(`${command}: jump to the real oldest evidence pauses Follow output`, async () => {
					const current = await viewport(panel);
					return current?.row === 1 && current.follow === "false";
				});
				const before = await seek(panel, readerRow, 1);
				await viewport(panel, "doc.documentElement.dataset.beforeFollowReload = 'true';");
				// The renderer debounces persisted reader state; wait for that write before replacing it.
				await sleep(200);
				panel = await reload(panel);
				let restored: ReaderViewport | undefined;
				await waitFor(`${command}: reload restores the same reader row and pixel offset`, async () => {
					restored = await viewport(panel);
					return restored?.fresh && restored.saved && restored.follow === "false" && restored.row === before.row
						&& Math.abs(restored.offset - before.offset) <= 2 && restored.mounted <= 164;
				}).catch(error => { throw new Error(`${error.message}; before=${JSON.stringify(before)}, restored=${JSON.stringify(restored)}`, { cause: error }); });
				await seek(panel, readerRow - 120, -1);
				await seek(panel, readerRow + 160, 1);
				assert.ok(await panel.evaluate<boolean>(`
					const transcript = doc.querySelector('.transcript');
					const latest = doc.querySelector('.header [aria-label="Jump to latest"]');
					if (!latest?.checkVisibility() || latest.disabled || transcript.textContent.includes(${tailText}) || transcript.textContent.includes(${oldestText})) return false;
					latest.click();
					return true;
				`));
				await waitFor(`${command}: jump to the actual latest evidence leaves Follow output paused`, () => panel.evaluate<boolean>(`
					const transcript = doc.querySelector('.transcript');
					return doc.querySelector('.follow-output').ariaPressed === 'false'
						&& transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop <= 1
						&& [...transcript.querySelectorAll(':scope > .msg')].at(-1)?.textContent.includes(${tailText});
				`));
				await vscode.commands.executeCommand(command, session);
				if (command === "ompPilot.openInEditor") panel = await reload(panel);
				await waitFor(`${command}: reopened at the actual latest row`, () => atCurrentTail(panel));
				await panel.detach();
			};
			if (surface === "editor") {
				await exercise("ompPilot.openInEditor");
			} else {
				const tab = await waitFor("editor tab for the paged follow fixture", () =>
					vscode.window.tabGroups.all.flatMap(group => group.tabs).find(tab =>
						tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith("ompPilot.chat") && tab.label === title));
				assert.ok(await vscode.window.tabGroups.close(tab));
				await vscode.commands.executeCommand("ompPilot.openInSidebar", session);
				const workbench = await Workbench.connect();
				try {
					await workbench.withRoomForSidebarView("Chat", async () => {
						panel = await chat();
						await exercise("ompPilot.openInSidebar");
					});
				} finally { workbench.close(); }
			}
		} finally {
			driver?.close();
			await stopAndClose(session, client);
			await waitFor("follow output session stopped", () => readMeta(session)?.status === "stopped");
			const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab =>
				tab.input instanceof vscode.TabInputWebview && tab.label === title);
			if (tabs.length) await vscode.window.tabGroups.close(tabs);
		}
	});

	it("promotes standalone live tool cards on late output and completion", async function () {
		this.timeout(40_000);
		const title = "Standalone live tool promotion";
		const previous = new Set(sessionIds());
		await vscode.commands.executeCommand("ompPilot.newSession", workspace);
		const session = await waitFor("new standalone tool session", () => sessionIds().find(id => !previous.has(id)));
		let driver: DevTools | undefined;
		let client: HostClient | undefined;
		try {
			const meta = await waitFor("standalone tool session ready", () => {
				const current = readMeta(session);
				return current?.status === "idle" && current.permissionState?.status === "ready" ? current : undefined;
			});
			const { client: source } = await HostClient.connect(meta.socket, "e2e-tool-promotion");
			client = source;
			source.send({ t: "rename", title });
			const ui = driver = await DevTools.connect();
			const panel = await waitFor(`visible chat: ${title}`, () => ui.findChat(title));
			const emit = (id: string, ...frames: OmpFrame[]) => source.send({ t: "rpc", cmd: { id, type: "test_emit", frames } });
			const notice = (message: string): OmpFrame => ({ type: "notice", message });
			const result = (text: string) => ({ content: [{ type: "text", text }] });
			const rootTool = { toolName: "bash", toolCallId: "promoted-root" };
			const childTool = { toolName: "bash", toolCallId: "promoted-child" };
			const worker = "PromotionWorker";
			const child = (event: OmpFrame): OmpFrame => ({ type: "subagent_event", payload: { id: worker, event } });
			const childId = `${worker}:${childTool.toolCallId}`;
			const inspect = (callId: string, markerText: string) => `
				const transcript = doc.querySelector('.transcript');
				const follow = doc.querySelector('.follow-output');
				const cards = transcript.querySelectorAll(${JSON.stringify(`details[data-tool-call-id="${callId}"]`)});
				const card = cards[0];
				const row = card?.closest('[data-row-key]');
				const marker = [...transcript.querySelectorAll(':scope > .notice')].find(node => node.textContent === ${JSON.stringify(markerText)});
				const rows = [...transcript.children];
				const order = cards.length === 1 && row?.parentElement === transcript && marker ? Math.sign(rows.indexOf(row) - rows.indexOf(marker)) : 0;
				const tailGap = () => transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop;
				const output = card?.querySelector('.tool-output')?.textContent ?? '';
				const summary = card?.querySelector(':scope > summary');
			`;

			// No assistant call blocks: both tools own separate transcript rows.
			const rootMarker = "Root notice after tool start";
			emit("promotion-root-start", { type: "agent_start" }, notice("Earlier transcript output\n".repeat(120)),
				{ ...rootTool, type: "tool_execution_start", args: { command: "echo root" } },
				{ ...rootTool, type: "tool_execution_update", partialResult: result("Initial root output") }, notice(rootMarker));
			await waitFor("one running root card before the intervening notice", () => panel.evaluate<boolean>(`
				${inspect(rootTool.toolCallId, rootMarker)}
				const count = doc.querySelector('.footer .tool-count');
				return order === -1 && card.dataset.status === 'running' && output.includes('Initial root output')
					&& count?.checkVisibility() && count.textContent === 'Tools: 1' && count.title === 'Tool calls in-flight';
			`));
			emit("promotion-root-update", { ...rootTool, type: "tool_execution_update", partialResult: result("Initial root output\nLate root output") });
			await waitFor("one updated root card after the notice at the followed tail", () => panel.evaluate<boolean>(`
				${inspect(rootTool.toolCallId, rootMarker)}
				return order === 1 && card.dataset.status === 'running' && output.includes('Late root output')
					&& follow.ariaPressed === 'true' && tailGap() <= 1;
			`));

			const childMarker = "Root notice after subagent tool start";
			emit("promotion-child-start", { type: "subagent_lifecycle", payload: { id: worker, status: "started" } },
				child({ ...childTool, type: "tool_execution_start", args: { command: "echo child" } }),
				child({ ...childTool, type: "tool_execution_update", partialResult: result("Initial child output") }), notice(childMarker));
			await waitFor("one running subagent card before the intervening notice", () => panel.evaluate<boolean>(`
				${inspect(childId, childMarker)}
				return order === -1 && card.dataset.status === 'running' && output.includes('Initial child output') && tailGap() <= 1;
			`));
			const pausedTop = await panel.evaluate<number>(`
				${inspect(childId, childMarker)}
				if (follow.ariaPressed !== 'true') return;
				summary.focus({ preventScroll: true });
				summary.click();
				follow.click();
				transcript.scrollTop = transcript.scrollHeight - transcript.clientHeight - 120;
				const { promise, resolve } = Promise.withResolvers();
				doc.defaultView.requestAnimationFrame(() => doc.defaultView.requestAnimationFrame(resolve));
				await promise;
				if (follow.ariaPressed === 'false' && tailGap() >= 100 && card.open && doc.activeElement === summary) return transcript.scrollTop;
			`);
			assert.ok(pausedTop && pausedTop > 0, "expected a focused, expanded subagent card while following is paused above the tail");
			const staysPaused = `follow.ariaPressed === 'false' && tailGap() >= 100 && Math.abs(transcript.scrollTop - ${pausedTop}) <= 1 && card.open`;
			const lateChildResult = result("Initial child output\nLate child output");
			emit("promotion-child-update", child({ ...childTool, type: "tool_execution_update", partialResult: lateChildResult }));
			await waitFor("updated subagent output stays before the notice while its card has focus", () => panel.evaluate<boolean>(`
				${inspect(childId, childMarker)}
				return order === -1 && card.dataset.status === 'running' && output.includes('Late child output') && ${staysPaused} && doc.activeElement === summary;
			`));
			await panel.evaluate(`doc.querySelector('.transcript').focus({ preventScroll: true });`);
			await waitFor("one updated subagent card after the notice without following the tail", () => panel.evaluate<boolean>(`
				${inspect(childId, childMarker)}
				return order === 1 && card.dataset.status === 'running' && output.includes('Late child output') && ${staysPaused} && doc.activeElement === transcript;
			`));

			const completionMarker = "Root notice before subagent tool completion";
			emit("promotion-child-before-end", notice(completionMarker));
			await waitFor("completion notice after the still-running subagent card", () => panel.evaluate<boolean>(`
				${inspect(childId, completionMarker)}
				return order === -1 && card.dataset.status === 'running';
			`));
			emit("promotion-child-end", child({ ...childTool, type: "tool_execution_end", result: lateChildResult }));
			await waitFor("one completed subagent card after the notice, with unchanged output and preserved UI state", () => panel.evaluate<boolean>(`
				${inspect(childId, completionMarker)}
				return order === 1 && card.dataset.status === 'done' && output.includes('Late child output') && ${staysPaused};
			`));
			emit("promotion-root-end", { ...rootTool, type: "tool_execution_end", result: result("Late root output") });
			await waitFor("the Tools pill to disappear after the last call ends", () => panel.evaluate<boolean>(`
				return !doc.querySelector('.footer .tool-count')?.checkVisibility();
			`));
			await panel.detach();
		} finally {
			driver?.close();
			const processes = readMeta(session);
			await stopAndClose(session, client);
			await waitFor("standalone tool session and its processes stopped", () => {
				const current = readMeta(session);
				return current?.status === "stopped" && !pidAlive(processes?.pid ?? current.pid) && !pidAlive(processes?.ompPid ?? current.ompPid);
			});
		}
	});

	it("renders compact wait progress and preserves job status after the call ends", async function () {
		this.timeout(40_000);
		const title = "Compact wait progress";
		const previous = new Set(sessionIds());
		await vscode.commands.executeCommand("ompPilot.newSession", workspace);
		const session = await waitFor("new wait progress session", () => sessionIds().find(id => !previous.has(id)));
		let driver: DevTools | undefined;
		let client: HostClient | undefined;
		try {
			const meta = await waitFor("wait progress session ready", () => {
				const current = readMeta(session);
				return current?.status === "idle" && current.permissionState?.status === "ready" ? current : undefined;
			});
			const { client: source } = await HostClient.connect(meta.socket, "e2e-wait-progress");
			client = source;
			source.send({ t: "rename", title });
			const ui = driver = await DevTools.connect();
			const panel = await waitFor(`visible chat: ${title}`, () => ui.findChat(title));
			const emit = (id: string, ...frames: OmpFrame[]) => source.send({ t: "rpc", cmd: { id, type: "test_emit", frames } });
			const call = { toolName: "wait", toolCallId: "desktop-wait" };
			const log = "local://fixture.log";
			const details = { op: "wait", jobs: [
				{ id: "bg_1", type: "bash", status: "running", label: `make test-long >${log} 2>&1`, durationMs: 68_000 },
			] };
			const result = (text: string) => ({ content: [{ type: "text", text }], details });
			const inspect = `
				const card = doc.querySelector(${JSON.stringify(`details[data-tool-call-id="${call.toolCallId}"]`)});
				const summary = card?.querySelector(':scope > summary');
				if (!summary?.checkVisibility()) return false;
				if (!card.open) summary.click();
				const header = summary.querySelector('.wait-summary');
				const rows = card.querySelector('.wait-rows');
			`;

			emit("desktop-wait-live", { type: "agent_start" },
				{ ...call, type: "tool_execution_start", args: {} },
				{ ...call, type: "tool_execution_update", args: {}, partialResult: result("") });
			await waitFor("compact running wait without an inferred log link or output block", () => panel.evaluate<boolean>(`
				${inspect}
				return card.dataset.status === 'running' && header?.textContent === 'Waiting on 1 job'
					&& rows?.innerText.includes('Running · 1m8s') && !rows.querySelector('a')
					&& !card.querySelector('.tool-output pre');
			`));
			const finalText = "No job finished.";
			emit("desktop-wait-end", { ...call, type: "tool_execution_end", result: {
				...result(finalText), details: { ...details, jobs: [{ ...details.jobs[0], meta: { source: { type: "internal", value: log } } }] },
			} });
			await waitFor("ended wait with the running job and final result", () => panel.evaluate<boolean>(`
				${inspect}
				const link = rows?.querySelector(${JSON.stringify(`a[data-url="${log}"]`)});
				return card.dataset.status === 'done' && header?.textContent === 'Wait ended · 1 job still running'
					&& rows?.innerText.includes('Running · 1m8s')
					&& link?.checkVisibility() && link.textContent === 'Open log'
					&& card.querySelector('.tool-output')?.innerText.includes(${JSON.stringify(finalText)});
			`));
			await panel.detach();
		} finally {
			driver?.close();
			await stopAndClose(session, client);
			await waitFor("wait progress session stopped", () => readMeta(session)?.status === "stopped");
		}
	});

	it("shows one live summary below the desktop tool at the transcript tail with elapsed time in the footer", async function () {
		this.timeout(45_000);
		await joinEditorGroups();
		const title = "Live thinking summaries";
		const offHeadline = "Comparing its status…";
		const retained = [["Checking the live tool……", offHeadline, ...Array.from({ length: 29 }, (_, i) => `Checking tool evidence ${i + 1}.`)], ["Reading tool output."]];
		const previous = new Set(sessionIds());
		await vscode.commands.executeCommand("ompPilot.newSession", workspace);
		const summarySession = await waitFor("new summary session", () => sessionIds().find(session => !previous.has(session)));
		let workbench: Workbench | undefined;
		let summaryClient: HostClient | undefined;
		try {
			const meta = await waitFor("summary session ready", () => {
				const current = readMeta(summarySession);
				return current?.status === "idle" && current.permissionState?.status === "ready" ? current : undefined;
			});
			await vscode.commands.executeCommand("ompPilot.openSession", summarySession);
			workbench = await Workbench.connect(title);
			const { client } = await HostClient.connect(meta.socket, "e2e-desktop");
			summaryClient = client;
			client.send({ t: "rename", title });
			await client.next("named summary session", m => m.t === "meta" && m.meta.title === title);
			try {
				// The fake tool runs until abort; its long duration is only a backstop.
				const prompt = "slow 120000";
				client.send({ t: "rpc", cmd: { id: "live-transcript-tail", type: "prompt", message: prompt } });
				await client.next("live desktop tool output", m => m.t === "event" && m.ev.type === "tool_execution_update");
				await workbench.waitForWorkingTranscriptTail("Working...");
				const messageId = "live-desktop-provider-summary";
				const message = {
					role: "assistant",
					content: [
						{ type: "thinking", summary: true, thinking: ["Checking **the live tool**……", ...retained[0].slice(1)].join("\n") },
						{ type: "thinking", summary: true, thinking: retained[1][0] },
						{ type: "thinking", summary: true, thinking: " \n** **" },
						{ type: "thinking", thinking: "Unmarked reasoning" },
					],
					timestamp: Date.now(),
				};
				client.send({ t: "rpc", cmd: { id: "emit-live-summary", type: "test_emit", frames: [
					{ type: "message_update", messageId, message },
				] } });
				await workbench.waitForWorkingTranscriptTail("Reading tool output...");
				client.send({ t: "rpc", cmd: { id: "correct-live-summary", type: "test_emit", frames: [
					{ type: "message_update", messageId, message: { ...message, content: [{ type: "thinking", summary: true, thinking: "Verifying the result…" }] } },
				] } });
				await workbench.waitForWorkingTranscriptTail("Verifying the result...");
				client.send({ t: "rpc", cmd: { id: "restart-live-summary", type: "test_emit", frames: [
					{ type: "message_update", messageId, message: { ...message, content: [] }, assistantMessageEvent: { type: "start" } },
				] } });
				await workbench.waitForWorkingTranscriptTail("Working...");
				client.send({ t: "rpc", cmd: { id: "finish-live-summary-retry", type: "test_emit", frames: [
					{ type: "message_end", messageId, message },
				] } });
				await workbench.waitForWorkingTranscriptTail("Reading tool output...");
				client.send({ t: "rpc", cmd: { id: "desktop-compaction-start", type: "test_emit", frames: [{ type: "auto_compaction_start", reason: "threshold" }] } });
				await workbench.waitForCompactionProgress();
				client.send({ t: "rpc", cmd: { id: "desktop-compaction-skipped", type: "test_emit", frames: [{ type: "auto_compaction_end", skipped: true, aborted: false, willRetry: false }] } });
				await workbench.waitForWorkingTranscriptTail("Reading tool output...");

				const worker = "DesktopWorker";
				const activeWorker = { id: worker, status: "running", description: "Check desktop task rows" };
				const sibling = { id: "DesktopSibling", status: "running", description: "Keep desktop sibling running" };
				const child = (event: Record<string, unknown>) => ({ type: "subagent_event", payload: { id: worker, event } });
				const assigned = "DesktopAssigned";
				const assignment = "Check the retained assignment in the desktop transcript";
				client.send({ t: "rpc", cmd: { id: "desktop-task-content", type: "test_emit", subagents: [activeWorker], frames: [
					{ type: "subagent_lifecycle", payload: { ...activeWorker, status: "started" } },
					{ type: "subagent_progress", payload: { progress: { id: worker, status: "running", durationMs: 0 } } },
					child({ type: "message_end", messageId: "assignment", message: { role: "user", content: "Check task row placement", timestamp: Date.now() } }),
					child({ type: "message_end", messageId: "first", message: { role: "assistant", content: [
						{ type: "thinking", thinking: "Checking task attribution" },
						{ type: "text", text: "First desktop worker update" },
					] } }),
					{ type: "notice", message: "Root event between task rows" },
					{ type: "message_end", messageId: "root-advice", message: {
						role: "custom", customType: "advisor", display: true, content: "<advisory>Model-facing wrapper</advisory>",
						details: { notes: [{ note: "Review the status label", severity: "concern", turnsAgo: 1 }] },
					} },
					{ type: "message_end", messageId: "desktop-async-notify", message: {
						role: "custom", customType: "async-notify", display: true, content: "<system-notice>Long model-facing command</system-notice>",
						details: { reports: [{ id: "bg_17", type: "bash", pattern: "ready", lines: ["  <ready>"], running: true, omitted: 0, stopped: false }] },
					} },
					child({ type: "message_end", messageId: "task-advice", message: {
						role: "custom", customType: "advisor", display: true, content: "Compare <status> with src/status.ts",
					} }),
					child({ type: "message_end", messageId: "thinking-only", message: { role: "assistant", content: [
						{ type: "thinking", thinking: "Checking task attribution" },
					] } }),
					child({ type: "message_end", messageId: "provider-thinking", message: { role: "assistant", content: [
						{ type: "thinking", summary: true, thinking: "Checking the output.", duration: 0 },
					] } }),
					child({ type: "tool_execution_start", toolCallId: "desktop-child-tool", toolName: "bash", args: { command: "echo verified" } }),
					{ type: "subagent_progress", payload: { assignment, progress: { id: assigned, status: "completed" } } },
				] } });
				await workbench.waitForDesktopTaskAssignment(assigned, assignment, "fallback");
				client.send({ t: "rpc", cmd: { id: "desktop-task-assignment-prompt", type: "test_emit", frames: [
					{ type: "subagent_event", payload: { id: assigned, event: { type: "message_end", messageId: "desktop-assigned", message: {
						role: "user", content: `Complete assignment thoroughly:\n\n${assignment}`, timestamp: Date.now(),
					} } } },
				] } });
				await workbench.waitForDesktopTaskAssignment(assigned, assignment, "prompt");
				await workbench.waitForInlineDesktopTask(worker, "running");
				await workbench.waitForRetainedThinkingSummaries(retained);
				await workbench.checkAdvisorCards(worker);
				await workbench.checkBackgroundOutputCard();
				client.send({ t: "rpc", cmd: { id: "desktop-task-sibling", type: "test_emit", subagents: [activeWorker, sibling], frames: [
					{ type: "subagent_lifecycle", payload: { ...sibling, status: "started" } },
				] } });
				await workbench.waitForInlineDesktopTask(worker, "running", sibling.description);

				// The wait tool finishes without reporting the missing worker's outcome.
				client.send({ t: "rpc", cmd: { id: "desktop-task-registry", type: "test_emit", subagents: [sibling], frames: [
					{ type: "tool_execution_end", toolCallId: "desktop-wait", toolName: "wait", result: { content: [], details: { op: "wait", jobs: [] } } },
				] } });
				await workbench.waitForInlineDesktopTask(worker, "inactive", sibling.description);

				// The parent is still running when the sibling's async delivery arrives.
				// It has no wait result or terminal lifecycle frame to clear the strip.
				client.send({ t: "rpc", cmd: { id: "desktop-async-task-delivery", type: "test_emit", subagents: [], frames: [
					{ type: "message_end", messageId: "desktop-async-task-result", message: {
						role: "custom", customType: "async-result", display: true, attribution: "agent",
						content: ["<system-notice>", "Resume your work using the result below.", "Desktop sibling output", "</system-notice>"].join("\n"),
						details: { jobs: [{ jobId: "desktop-sibling-job", agentId: sibling.id, type: "task", status: "completed" }] },
					} },
				] } });
				await workbench.waitForInlineDesktopTask(worker, "inactive");
				assert.equal(readMeta(summarySession)?.status, "working");

				client.send({ t: "rpc", cmd: { id: "desktop-task-completion", type: "test_emit", subagents: [], frames: [
					{ type: "subagent_lifecycle", payload: { id: worker, status: "completed" } },
					{ type: "tool_execution_end", toolCallId: "desktop-task-call", toolName: "task", result: { content: [], details: { results: [{
						id: worker, exitCode: 0, output: '{"answer":42,"notes":["desktop task result"]}',
						structuredOutput: { source: "agent", mode: "permissive", status: "valid", data: { notes: ["desktop task result"], answer: 42 } },
					}] } } },
				] } });
				await workbench.waitForInlineDesktopTask(worker, "completed");
			} finally {
				client.send({ t: "rpc", cmd: { id: "stop-live-transcript-tail", type: "abort" } });
				await waitFor("session idle after the desktop live tool was aborted", () => readMeta(summarySession)?.status === "idle");
			}
			await workbench.waitForRetainedThinkingSummaries(retained);
			await workbench.checkFollowThroughRowGrowth();
			const tab = await waitFor("active summary chat tab", () => {
				const active = vscode.window.tabGroups.activeTabGroup.activeTab;
				return active?.input instanceof vscode.TabInputWebview && active.label === title ? active : undefined;
			});
			assert.ok(await vscode.window.tabGroups.close(tab));
			await vscode.commands.executeCommand("ompPilot.openSession", summarySession);
			await workbench.waitForRetainedThinkingSummaries(retained);
			await workbench.checkBackgroundOutputCard();
			await workbench.chooseChatSessionAction("Find in conversation");
			await workbench.waitForWebview("search the restored conversation for a line not shown in Working", `
				const input = doc.querySelector('.find-input');
				if (!input?.checkVisibility()) return false;
				input.value = ${JSON.stringify(offHeadline)};
				input.dispatchEvent(new doc.defaultView.Event('input', { bubbles: true }));
				return true;
			`);
			await workbench.waitForWebview("Find reveals the exact retained provider line once", `
				const match = doc.querySelector('.transcript > .msg.assistant:not(.sa-entry) .thinking-summary-line mark.current');
				return doc.querySelector('.find-status')?.textContent === '1/1'
					&& match?.checkVisibility() && match.textContent === ${JSON.stringify(offHeadline)};
			`);
		} finally {
			workbench?.close();
			await stopAndClose(summarySession, summaryClient);
			await waitFor("summary session host exited", () => {
				const meta = readMeta(summarySession);
				return meta?.status === "stopped" && !pidAlive(meta.pid);
			});
		}
	});

	it("labels compaction and keeps the transcript Ready divider transient", async function () {
		this.timeout(45_000);
		await joinEditorGroups();
		const title = "Transcript divider fixture";
		const previous = new Set(sessionIds());
		await vscode.commands.executeCommand("ompPilot.newSession", workspace);
		const session = await waitFor("new divider session", () => sessionIds().find(id => !previous.has(id)));
		let client: HostClient | undefined;
		let workbench: Workbench | undefined;
		try {
			const meta = await waitFor("divider session ready", () => {
				const current = readMeta(session);
				return current?.status === "idle" && current.permissionState?.status === "ready" ? current : undefined;
			});
			await vscode.commands.executeCommand("ompPilot.openSession", session);
			const { client: source } = await HostClient.connect(meta.socket, "e2e-transcript-dividers");
			client = source;
			source.send({ t: "rename", title });
			await waitFor("named divider session", () => readMeta(session)?.title === title);
			workbench = await Workbench.connect(title);
			await workbench.waitForTranscriptReady(false);

			source.send({ t: "rpc", cmd: { type: "prompt", id: "divider-first-turn", message: "First divider reply" } });
			await source.next("first prompt settled", m => m.t === "event" && m.ev.type === "session_settled");
			await workbench.waitForTranscriptReady(true);
			const sentFromComposer = "Second divider reply";
			await workbench.submitWithReadyDivider(sentFromComposer);
			await source.next("composer prompt reached OMP", m => m.t === "event" && m.ev.type === "message_end" && JSON.stringify(m.ev.message)?.includes(JSON.stringify(sentFromComposer)) === true);
			await source.next("composer prompt settled", m => m.t === "event" && m.ev.type === "session_settled");
			await workbench.waitForTranscriptReady(true);

			const compactId = "divider-compact";
			source.send({ t: "rpc", cmd: { type: "compact", id: compactId, testHoldAfterStart: true } });
			const start = await source.next("compaction start or refusal", m => m.t === "event" && m.ev.type === "manual_compaction_start" || m.t === "response" && m.res.id === compactId);
			assert.ok(start.t === "event", `Expected compaction to start: ${JSON.stringify(start)}`);
			await workbench.waitForCompactionProgress();
			source.send({ t: "rpc", cmd: { type: "get_test_release_compact", id: "divider-release" } });
			const result = await source.next("compaction result", m => m.t === "response" && m.res.id === compactId);
			assert.ok(result.t === "response" && result.res.success, `Expected compaction to succeed: ${JSON.stringify(result)}`);
			await workbench.waitForCompactionSummary();

			const tab = await waitFor("active divider session chat tab", () => {
				const active = vscode.window.tabGroups.activeTabGroup.activeTab;
				return active?.input instanceof vscode.TabInputWebview && active.label === readMeta(session)?.title ? active : undefined;
			});
			assert.ok(await vscode.window.tabGroups.close(tab));
			await vscode.commands.executeCommand("ompPilot.openSession", session);
			await workbench.waitForCompactionSummary();
			await workbench.waitForTranscriptReady(false);
		} finally {
			workbench?.close();
			await stopAndClose(session, client);
			await waitFor("divider session host stopped", () => readMeta(session)?.status === "stopped");
		}
	});

	it("keeps up with sustained live subtask output", async function () {
		this.timeout(75_000);
		await joinEditorGroups();
		const previous = new Set(sessionIds());
		// Open in the final viewport without moving a live webview between editor groups.
		const config = vscode.workspace.getConfiguration("ompPilot");
		const originalLocation = config.inspect<string>("panelLocation")?.workspaceValue;
		await config.update("panelLocation", "active", vscode.ConfigurationTarget.Workspace);
		try {
			await vscode.commands.executeCommand("ompPilot.newSession", workspace);
		} finally {
			await config.update("panelLocation", originalLocation, vscode.ConfigurationTarget.Workspace);
		}
		const session = await waitFor("new sustained subtask session", () => sessionIds().find(id => !previous.has(id)));
		const title = `Sustained live subtask fixture ${session}`;
		let client: HostClient | undefined;
		let workbench: Workbench | undefined;
		let tab: vscode.Tab | undefined;
		try {
			const meta = await waitFor("sustained subtask session ready", () => {
				const current = readMeta(session);
				return current?.status === "idle" && current.permissionState?.status === "ready" ? current : undefined;
			});
			const { client: source } = await HostClient.connect(meta.socket, "e2e-live-subtasks");
			client = source;
			source.send({ t: "rename", title });
			await waitFor("named sustained subtask session", () => readMeta(session)?.title === title);
			tab = await waitFor("active sustained subtask editor", () => {
				const active = vscode.window.tabGroups.activeTabGroup.activeTab;
				return active?.input instanceof vscode.TabInputWebview && active.label === title ? active : undefined;
			});
			workbench = await Workbench.connect(title);
			await workbench.waitForTranscriptReady(false);
			const emit = (id: string, frames: OmpFrame[], isStreaming?: boolean) => source.send({
				t: "rpc", cmd: { id, type: "test_emit", frames, ...(isStreaming === undefined ? {} : { state: { isStreaming, isSettled: !isStreaming } }) },
			});
			const child = (id: string, event: OmpFrame): OmpFrame => ({ type: "subagent_event", payload: { id, event } });
			const terminalText = (id: string) => `Verification complete for ${id}.`;
			const workersPerCohort = 4;
			const ticksBetweenCohorts = 4;
			const terminalTick = 15;
			const waves = Array.from({ length: 3 }, (_, phase) => Array.from({ length: 40 }, (_, worker) => `LiveSubtask-${phase + 1}-${worker + 1}`));
			const sent: { frames: number; terminals: number; elapsedMs: number }[] = [];
			// The host also polls get_state; keep the fake's state consistent with its events.
			const openingText = "Starting the parallel source checks.";
			emit("sustained-start", [{ type: "agent_start" }, {
				type: "message_end", messageId: "sustained-opening", message: { role: "assistant", content: [{ type: "text", text: openingText }] },
			}], true);
			await workbench.waitForRootActivity("working");
			// Start timing only after the working transcript has left the empty state and painted a row.
			await workbench.waitForRestoredAssistant(openingText);
			const observed = await workbench.observeLiveSubtasks(waves, async () => {
				for (const [phase, ids] of waves.entries()) {
					const started = performance.now();
					const workers = ids.map(id => ({ id, thought: "Check the reported offsets against the source.", text: "", stdout: "" }));
					let count = 0;
					let terminals = 0;
					const lastLaunch = (ids.length / workersPerCohort - 1) * ticksBetweenCohorts;
					for (let tick = 0; tick <= lastLaunch + terminalTick; tick++) {
						const frames: OmpFrame[] = [];
						for (const [index, worker] of workers.entries()) {
							const { id, thought } = worker;
							const age = tick - Math.floor(index / workersPerCohort) * ticksBetweenCohorts;
							if (age < 0 || age > terminalTick) continue;
							const bash = { toolName: "bash", toolCallId: "inspect" };
							if (age === 0) {
								frames.push({ type: "subagent_lifecycle", payload: { id, status: "started", description: `Verify source offsets for ${id}` } });
							} else if (age === 1) {
								frames.push(child(id, { ...bash, type: "tool_execution_start", args: { command: "rg -n offset src" } }));
							} else if (age <= 5) {
								worker.stdout += `src/segment-${index}.ts:${age * 11}: verified offset for block ${age}\n`;
								const evidence = { content: [{ type: "text", text: worker.stdout }], details: { exitCode: 0 } };
								frames.push(child(id, age === 5 ? { ...bash, type: "tool_execution_end", result: evidence }
									: { ...bash, type: "tool_execution_update", partialResult: evidence }));
							} else {
								if (age > 6) worker.text += `\n\n### Segment ${age - 6}\n\nThe offset in \`src/segment-${index}.ts\` includes its leading separator. `
									+ `The narrow scan returned block ${age - 6} in the expected range. Keep the boundary check and the original ordering when combining the results.`;
								const update = child(id, {
									type: age === 6 ? "message_start" : age === terminalTick ? "message_end" : "message_update",
									messageId: "analysis", message: { role: "assistant", content: [{ type: "thinking", thinking: thought }, { type: "text", text: worker.text }] },
								});
								frames.push(update);
								// The native stream can repeat the same cumulative snapshot before adding more text.
								if (age > 6 && age < terminalTick) frames.push(update, update);
								if (age === terminalTick) {
									frames.push({ type: "subagent_lifecycle", payload: { id, status: "completed", result: { output: terminalText(id), exitCode: 0 } } });
									terminals++;
								}
							}
						}
						const requestId = `sustained-${phase}-${tick}`;
						emit(requestId, frames);
						count += frames.length;
						const reply = await source.next(requestId, msg => msg.t === "response" && msg.res.id === requestId);
						assert.ok(reply.t === "response" && reply.res.success);
					}
					sent.push({ frames: count, terminals, elapsedMs: Math.round(performance.now() - started) });
				}
			});
			const measurements = observed.phases.map((result, phase) => {
				const { frames, terminals, elapsedMs } = sent[phase];
				return `live subtasks wave ${phase + 1}: ${frames} frames sent in ${elapsedMs} ms; terminal markers sent/ingress/batch-applied `
					+ `${terminals}/${result.ingress.length}/${result.applied.length}; peak/final marker backlog ${result.peakBacklog}/${result.backlog}; `
					+ `rAF max/p95 ${result.maxFrameGapMs.toFixed(1)}/${result.p95FrameGapMs.toFixed(1)} ms (${result.frameSamples} gaps)`;
			});
			measurements.push(`peak mounted transcript rows (live and reader scan): ${observed.peakMountedRows}`);
			measurements.push(`viewport scan: ${observed.scan}`);
			fs.writeFileSync(path.join(path.dirname(env("OMP_E2E_RESULT")), "live-subtasks.log"), measurements.join("\n") + "\n");
			for (const [phase, ids] of waves.entries()) {
				const result = observed.phases[phase];
				assert.equal(sent[phase].terminals, ids.length);
				assert.deepEqual(result.ingress, ids, `wave ${phase + 1}: terminal marker ingress order`);
				assert.deepEqual(result.applied, ids, `wave ${phase + 1}: terminal marker batch application order`);
				assert.equal(result.backlog, 0);
				assert.ok(result.frameSamples > 0, `wave ${phase + 1}: expected live rAF samples`);
			}
			const ids = waves.flat();
			assert.equal(observed.completed.length, ids.length, `completed task titles; ${observed.scan}`);
			assert.deepEqual(observed.completed, ids.map(id => ({ id, status: "completed" })), `completed task titles in reading order; ${observed.scan}`);
			const headings = Array.from({ length: terminalTick - 6 }, (_, i) => `Segment ${i + 1}`);
			assert.equal(observed.assistant.length, ids.length, `retained assistant rows; ${observed.scan}`);
			assert.deepEqual(observed.assistant, ids.map(id => ({ id, headings })), "cumulative assistant output should retain each segment once and in order");
			assert.equal(observed.outputs.length, ids.length, `terminal output rows; ${observed.scan}`);
			assert.deepEqual(observed.outputs, ids.map(id => ({ id, text: terminalText(id) })));
			assert.equal(observed.finishedTools.length, ids.length, `finished tool cards; ${observed.scan}`);
			assert.deepEqual(observed.finishedTools, ids);
			const latest = ids.at(-1)!;
			assert.deepEqual(observed.liveTail, { id: latest, text: terminalText(latest) }, "Follow should show the last output before navigating history");
			assert.ok(observed.peakMountedRows > 0 && observed.peakMountedRows <= 164, `Mounted ${observed.peakMountedRows} rows (window plus pinned controls)`);
			assert.equal(observed.runningTasks, false, "no active child tasks should remain after all deliveries");
			assert.equal(observed.hidden, false, "rAF measurements require a visible panel");
			assert.equal(observed.resets, 0, "all three waves must use the same live transcript");
			emit("sustained-settled", [{ type: "session_settled" }], false);
			await workbench.waitForRootActivity("ready");
		} finally {
			workbench?.close();
			await stopAndClose(session, client);
			await waitFor("sustained subtask session host stopped", () => {
				const meta = readMeta(session);
				return meta?.status === "stopped" && !pidAlive(meta.pid);
			});
			if (tab) await vscode.window.tabGroups.close(tab);
		}
	});

	it("keeps background wait distinct from working across host refresh and chat reopen", async () => {
		await joinEditorGroups();
		const title = "Background wait fixture";
		const previous = new Set(sessionIds());
		await vscode.commands.executeCommand("ompPilot.newSession", workspace);
		const session = await waitFor("new background wait session", () => sessionIds().find(id => !previous.has(id)));
		let client: HostClient | undefined;
		let workbench: Workbench | undefined;
		try {
			const meta = await waitFor("background wait session ready", () => {
				const current = readMeta(session);
				return current?.status === "idle" && current.permissionState?.status === "ready" ? current : undefined;
			});
			({ client } = await HostClient.connect(meta.socket, "e2e-background-wait"));
			client.send({ t: "rename", title });
			await waitFor("named background wait session", () => readMeta(session)?.title === title);
			workbench = await Workbench.connect(title);
			await workbench.waitForTranscriptReady(false);
			client.send({ t: "rpc", cmd: { id: "background-start", type: "test_emit", state: { isSettled: false, isStreaming: true },
				frames: [{ type: "agent_start" }] } });
			await workbench.waitForRootActivity("working");
			client.send({ t: "rpc", cmd: { id: "background-yield", type: "test_emit", state: { isSettled: false, hasPendingAsyncWork: true, isStreaming: false },
				frames: [{ type: "agent_end", isTerminal: false, yielded: true, awaitingAsyncWork: true }] } });
			await client.next("unsettled host state after yield", m => m.t === "state" && !!m.state && typeof m.state === "object" && "hasPendingAsyncWork" in m.state && m.state.hasPendingAsyncWork === true);
			await workbench.waitForRootActivity("awaiting-background");
			const tab = await waitFor("editor tab for the background wait fixture", () =>
				vscode.window.tabGroups.all.flatMap(group => group.tabs).find(tab =>
					tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith("ompPilot.chat") && tab.label.endsWith(title)));
			assert.ok(await vscode.window.tabGroups.close(tab));
			await vscode.commands.executeCommand("ompPilot.openSession", session);
			await workbench.waitForRootActivity("awaiting-background");
			client.send({ t: "rpc", cmd: { id: "background-settled", type: "test_emit", state: { isSettled: true, hasPendingAsyncWork: false, isStreaming: false },
				frames: [{ type: "session_settled" }] } });
			await workbench.waitForTranscriptReady(true);
		} finally {
			workbench?.close();
			await stopAndClose(session, client);
			await waitFor("background wait session host stopped", () => readMeta(session)?.status === "stopped");
		}
	});

	it("shows Ready after a finished notification when OMP omits the prompt result", async function () {
		this.timeout(40_000);
		await joinEditorGroups();
		const previous = new Set(sessionIds());
		await vscode.commands.executeCommand("ompPilot.newSession", workspace);
		const session = await waitFor("new session for settlement recovery", () => sessionIds().find(id => !previous.has(id)));
		let client: HostClient | undefined;
		let workbench: Workbench | undefined;
		try {
			const meta = await waitFor("session ready for settlement recovery", () => {
				const current = readMeta(session);
				return current?.status === "idle" && current.permissionState?.status === "ready" ? current : undefined;
			});
			({ client } = await HostClient.connect(meta.socket, "e2e-settlement"));
			const title = "Settlement recovery";
			client.send({ t: "rename", title });
			await client.next("named recovery session", m => m.t === "meta" && m.meta.title === title);
			workbench = await Workbench.connect(title);
			const logPath = env("OMP_E2E_PILOT_LOG");
			const logLines = () => fs.readFileSync(logPath, "utf8").split("\n");
			const lifecycleLines = () => logLines().filter(line => line.includes(`[lifecycle] [${session}] `));
			const applied = (lines: string[], batch: string) => lines.some(line => line.includes(`chat applied batch=${batch} handled=`));
			const setLevel = async (level: "Info" | "Debug") => {
				const selection = vscode.commands.executeCommand("workbench.action.setLogLevel");
				await workbench!.pickByPlaceholder("Set Log Level", "OMP Pilot");
				await workbench!.pickByPlaceholder("OMP Pilot: Select log level", level);
				await selection;
			};
			await workbench.waitForTranscriptReady(false);
			await setLevel("Debug");
			const taskId = "private-task-name";
			const siblingId = "private-sibling-name";
			const parentToolCallId = "private-launch-call";
			const messageId = "private-task-message";
			const text = "private-task-output";
			const siblingText = "private-sibling-output";
			const unknownType = "private-unknown-event";
			const prompt = "Completed reply";
			const progress = (id: string, durationMs: number, output: string) => ({
				type: "subagent_progress", payload: { id, agent: "scout", parentToolCallId,
					progress: { id, status: "running", currentTool: "yield", durationMs, text: output } },
			});
			const childUpdate = { type: "subagent_event", payload: { id: taskId, event: {
				type: "message_update", messageId, message: { role: "assistant", content: text },
			} } };
			client.send({ t: "rpc", cmd: { id: "missing-result", type: "prompt", message: prompt, testHoldAdmission: true, testOmitPromptResult: true } });
			client.send({ t: "rpc", cmd: { id: "task-progress", type: "get_test_emit", frames: [
				{ type: "agent_start" },
				{ type: "subagent_lifecycle", payload: { id: taskId, status: "started" } },
				progress(taskId, 123, text),
				progress(siblingId, 456, siblingText),
				childUpdate,
				childUpdate,
				{ type: unknownType, text },
			] } });
			await workbench.waitForRootActivity("working");
			const { batches, primary, sibling } = await waitFor("both task progress samples posted in the same burst", () => {
				const posted = lifecycleLines().flatMap(line => {
					const batch = line.match(/\bchat post=accepted batch=(\d+) events=\d+\b/)?.[1];
					const count = line.match(/\bsubagent_progress=(\d+)\b/)?.[1];
					const samples = [...line.matchAll(/subagent_progress \(sample\) owner=(task:[0-9a-f]{12}) agent=scout status=running tool=yield elapsedMs=(123|456) parent=call:[0-9a-f]{12}\b/g)];
					return batch && count && samples.length ? [{ batch, count: Number(count), samples }] : [];
				});
				const samples = posted.flatMap(batch => batch.samples);
				const primary = samples.find(sample => sample[2] === "123");
				const sibling = samples.find(sample => sample[2] === "456");
				return primary && sibling ? { batches: posted, primary, sibling } : undefined;
			});
			assert.notEqual(primary[1], sibling[1], "different tasks must have distinct progress sample aliases");
			assert.equal(batches.reduce((total, batch) => total + batch.count, 0), 2, "count both progress events across posted batches");
			await waitFor("the posted progress batches applied in chat and match the host samples", () => {
				const lines = lifecycleLines();
				return batches.every(({ batch }) => applied(lines, batch)) &&
					[primary, sibling].every(sample => lines.some(line => line.includes(`host ${sample[0]}`))) &&
					lines.some(line => line.includes(`host subagent_lifecycle owner=${primary[1]} status=started`));
			});
			const droppedOwner = await waitFor("host duplicate snapshot identity matches the delivered chat batch member at Debug", () => {
				const debug = logLines().filter(line => line.includes(`[${session}]`) && line.includes("[debug]"));
				const dropped = debug.find(line => line.includes("[event-drop] host") && line.includes("duplicate child assistant snapshot"))
					?.match(/(subagent_event\/message_update owner=(task:[0-9a-f]{12}) message=msg:[0-9a-f]{12})\b/);
				if (!dropped || !debug.some(line => line.includes("[event-drop]") && line.includes("webview unsupported-event"))) return;
				const detail = debug.find(line => line.includes("[lifecycle]") && line.includes(`(${dropped[1]})`));
				const batch = detail?.match(/\bchat batch=(\d+) events=\d+ .*\bmembers=/)?.[1];
				return batch && applied(lifecycleLines(), batch) ? dropped[2] : undefined;
			});
			assert.equal(droppedOwner, primary[1], "the deduplicated child update must use the same owner alias as its progress sample");
			assert.ok(!logLines().some(line => line.includes(`[trace] [${session}] `)), "Debug must not enable raw protocol Trace");
			await setLevel("Info");
			// Notifications are suppressed while the chat is attended. Leave its tab open.
			await vscode.window.showTextDocument(vscode.Uri.file(existingFile));
			await workbench.prepareNotification();
			client.send({ t: "rpc", cmd: { id: "release-prompt", type: "get_test_release_prompt" } });
			await client.next("model loop ended", m => m.t === "event" && m.ev.type === "agent_end");
			await client.next("quiescent state refreshed", m => m.t === "state" && !!m.state && typeof m.state === "object" && "isSettled" in m.state && m.state.isSettled === true);
			await workbench.waitForNotification(`omp finished: ${title}`);
			await vscode.commands.executeCommand("ompPilot.openSession", session);
			await workbench.waitForRootActivity("ready");
			await waitFor("shareable host and notification diagnostics", () => {
				const lines = lifecycleLines();
				return ["host agent_end", "host session_settled", "window notification=finished"].every(text => lines.some(line => line.includes(text)));
			});
			const diagnostics = logLines().filter(line => line.includes(`[${session}]`) && (line.includes("[lifecycle]") || line.includes("[event-drop]")));
			for (const value of [title, prompt, taskId, siblingId, parentToolCallId, messageId, text, siblingText, unknownType, workspace]) {
				assert.ok(!diagnostics.some(line => line.includes(value)), `shareable Debug and Info diagnostics must not expose ${value}`);
			}
		} finally {
			workbench?.close();
			await stopAndClose(session, client);
			await waitFor("settlement recovery session host stopped", () => readMeta(session)?.status === "stopped");
		}
	});

	it("shows outbound message and reply text without evidence settings across chat reopen", async () => {
		await joinEditorGroups();
		const title = "Outbound tool text fixture";
		const previous = new Set(sessionIds());
		await vscode.commands.executeCommand("ompPilot.newSession", workspace);
		const session = await waitFor("outbound session", () => sessionIds().find(id => !previous.has(id)));
		const meta = await waitFor("outbound session ready", () => {
			const current = readMeta(session);
			return current?.status === "idle" && current.permissionState?.status === "ready" ? current : undefined;
		});
		const { client } = await HostClient.connect(meta.socket, "e2e-desktop");
		let workbench: Workbench | undefined;
		try {
			client.send({ t: "rename", title });
			await waitFor("named outbound session", () => readMeta(session)?.title === title);
			await vscode.commands.executeCommand("ompPilot.openSession", session);
			workbench = await Workbench.connect(title);
			await workbench.waitForTranscriptReady(false);
			const text = ["Keep <status> literal.", "  Open **nothing** at src/session/status.ts."].join("\n");
			const peer = { toolCallId: "desktop-peer-message", toolName: "write" };
			const direct = { toolCallId: "desktop-direct-reply", toolName: "write" };
			const bridged = { toolCallId: "desktop-bridged-reply", toolName: "bash" };
			const reply = "A **repeated** reply.";
			const steering = ["Compare <status> literally.", "  Keep **the draft**."].join("\n");
			const launch = { toolCallId: "desktop-task-brief", toolName: "task" };
			const brief = ["Review the reconnect label.", "  Report **where** it wraps."].join("\n");
			const frames: OmpFrame[] = [
				{ type: "tool_execution_start", ...peer, args: { path: "agent://Builder", content: text } },
				{ type: "tool_execution_end", ...peer, result: { content: [{ type: "text", text: "Delivered to Builder." }], details: { message: { op: "send", to: "Builder", receipts: [{ to: "Builder", outcome: "injected" }] } } } },
				{ type: "tool_execution_start", ...direct, args: { path: "out://", content: "The **direct** check passed." } },
				{ type: "tool_execution_end", ...direct, result: { content: [{ type: "text", text: "Shown to the user." }] } },
				{ type: "tool_execution_start", ...bridged, args: { command: "run checks" } },
				{ type: "tool_execution_update", ...bridged, partialResult: { content: [], details: { replies: [reply] } } },
				{ type: "tool_execution_update", ...bridged, partialResult: { content: [], details: { replies: [reply, reply] } } },
				{ type: "tool_execution_end", ...bridged, result: { content: [{ type: "text", text: "Finished checks." }], details: { replies: [reply, reply] } } },
				{ type: "tool_execution_start", ...launch, args: { name: "LayoutReview", task: brief } },
				{ type: "tool_execution_end", ...launch, result: { content: [{ type: "text", text: "Launch not admitted." }] }, isError: true },
			];
			const emitId = "desktop-outbound-frames";
			const emitted = client.next("outbound fixture emission response", m => m.t === "response" && m.res.id === emitId);
			client.send({ t: "rpc", cmd: { id: emitId, type: "test_emit", subagents: [{ id: "Builder", agent: "Builder", status: "running" }], frames } });
			const emission = await emitted;
			assert.ok(emission.t === "response" && emission.res.success, `Outbound fixture emission failed: ${JSON.stringify(emission)}`);
			assert.deepEqual(emission.res.data, { emitted: frames.length });

			const steerId = "desktop-steer-builder";
			const steered = client.next("Builder steering response", m => m.t === "response" && m.res.id === steerId);
			client.send({ t: "rpc", cmd: { id: steerId, type: "steer_subagent", subagentId: "Builder", message: steering } });
			const steeringResult = await steered;
			assert.ok(steeringResult.t === "response" && steeringResult.res.success, `Builder steering failed: ${JSON.stringify(steeringResult)}`);

			const tools = {
				[peer.toolCallId]: { selector: ".tool-message-body", text: [text], noFileActions: true, status: "Delivery confirmed" },
				[direct.toolCallId]: { selector: ".tool-reply-body", text: ["The direct check passed."], markdown: true, noFileActions: true, status: "Accepted reply" },
				[bridged.toolCallId]: { selector: ".tool-reply-body", text: ["A repeated reply.", "A repeated reply."], markdown: true },
				[launch.toolCallId]: { selector: ".task-brief-text", text: [brief], status: "Task brief" },
			};
			await workbench.checkOutboundTranscript("live chat", tools, "Builder", steering);
			const tab = await waitFor("outbound chat tab", () => {
				const active = vscode.window.tabGroups.activeTabGroup.activeTab;
				return active?.input instanceof vscode.TabInputWebview && active.label === title ? active : undefined;
			});
			assert.ok(await vscode.window.tabGroups.close(tab));
			await vscode.commands.executeCommand("ompPilot.openSession", session);
			await workbench.waitForTranscriptReady(false);
			await workbench.checkOutboundTranscript("reopened chat", tools, "Builder", steering);
		} finally {
			workbench?.close();
			await stopAndClose(session, client);
			await waitFor("outbound session host exited", () => {
				const current = readMeta(session);
				return current?.status === "stopped" && !pidAlive(current.pid);
			});
		}
	});

	it("follows the selected session in Changed Files and opens single-file and aggregate history diffs", async () => {
		const { id, cwd } = await startChangedSession();
		const title = readMeta(id)?.title;
		assert.ok(title, "changed session has a title");
		const helloFile = path.join(cwd, "hello.txt");
		const existingFile = path.join(cwd, "existing.txt");
		const emptyId = `${id}-empty`;
		const emptyDir = sessionDir(emptyId);
		const emptyTitle = "Unchanged history fixture";
		const stamp = Date.now();
		const empty: SessionMeta = {
			id: emptyId, title: emptyTitle, cwd, status: "stopped", pid: 0, socket: path.join(emptyDir, "s.sock"),
			createdAt: stamp, updatedAt: stamp, changedFiles: 0,
		};
		const sessions = '.customview-tree [role="tree"][aria-label="Sessions"]';
		const sessionRows = `${sessions} [role="treeitem"]`;
		const header = '.part.sidebar .pane-header:has([aria-label="Changed Files actions"])';
		const collapsed = `${header}[aria-expanded="false"]`;
		const expanded = `${header}[aria-expanded="true"]`;
		const pane = '.part.sidebar .pane:has(> .pane-header [aria-label="Changed Files actions"])';
		const fileRows = `${pane} [role="treeitem"]`;
		const message = `${pane} .message`;
		const workbench = await Workbench.connect();
		try {
			fs.mkdirSync(emptyDir, { recursive: true });
			fs.writeFileSync(path.join(emptyDir, "meta.json"), JSON.stringify(empty));
			await vscode.commands.executeCommand("ompPilot.refresh");
			const selectSession = async (label: string) => {
				await vscode.commands.executeCommand("ompPilot.sessions.focus");
				await workbench.useNativeControl(`${sessionRows} .monaco-icon-name-container`, label);
				await workbench.waitForNativeControl(`${sessionRows}[aria-selected="true"] .monaco-icon-name-container`, label);
			};
			await vscode.commands.executeCommand("ompPilot.sessions.focus");
			await workbench.waitForNativeControl(`${collapsed} h3.title`, "Changed Files");
			await selectSession(title);
			// The native view can defer rendering its contents until first expanded.
			await workbench.useNativeControl(`${collapsed} h3.title`, "Changed Files");
			await workbench.waitForNativeControl(`${expanded} h3.title`, "Changed Files");
			await workbench.waitForNativeControl(`${expanded} .description`, `${title} (2)`);
			await workbench.waitForNativeControl(`${fileRows} .monaco-icon-name-container`, path.basename(helloFile));
			const historyLabels = `${fileRows}[aria-label*="Session Start vs. Current"] .monaco-icon-name-container`;
			await workbench.waitForNativeControl(historyLabels, path.basename(existingFile));
			await workbench.waitForNativeControl(message, "Select one session in Sessions to see its changed files.", false);

			await selectSession(emptyTitle);
			await workbench.waitForNativeControl(`${expanded} .description`, `${emptyTitle} (0)`);
			await workbench.waitForNativeControl(message, "No changed files for this session.");
			await workbench.waitForNativeControl(`${fileRows} .monaco-icon-name-container`, path.basename(helloFile), false);
			await workbench.useNativeControl('.part.sidebar .pane-header[aria-expanded="true"] h3.title', "Sessions");
			try {
				await workbench.waitForNativeControl('.part.sidebar .pane-header[aria-expanded="false"] h3.title', "Sessions");
				await workbench.waitForNativeControl(`${expanded} .description`, `${emptyTitle} (0)`);
				await vscode.commands.executeCommand("ompPilot.organize.hideFinished");
				await workbench.waitForNativeControl(message, "Select one session in Sessions to see its changed files.");
			} finally {
				await vscode.commands.executeCommand("ompPilot.organize.showFinished");
				await vscode.commands.executeCommand("ompPilot.sessions.focus");
			}

			await selectSession(title);
			await workbench.waitForNativeControl(`${expanded} .description`, `${title} (2)`);
			await workbench.waitForNativeControl(message, "No changed files for this session.", false);
			await workbench.useNativeControl(historyLabels, path.basename(existingFile));
			await waitFor("text diff tab for existing.txt", () =>
				vscode.window.tabGroups.all.some(g => g.tabs.some(t => t.label.includes("Session Start vs. Current") && t.input instanceof vscode.TabInputTextDiff && t.input.modified.fsPath === existingFile)),
			);

			await vscode.commands.executeCommand("ompPilot.sessions.focus");
			await vscode.commands.executeCommand("list.clear");
			await workbench.waitForNativeControl(message, "Select one session in Sessions to see its changed files.");
			await workbench.waitForNativeControl(`${expanded}:not(:has(.description:not(:empty))) h3.title`, "Changed Files");
			await workbench.waitForNativeControl(`${fileRows} .monaco-icon-name-container`, path.basename(helloFile), false);

			await vscode.commands.executeCommand("ompPilot.reviewChanges", id);
			const inputs = await waitFor("multi-file session history diff", () => {
				for (const group of vscode.window.tabGroups.all) {
					for (const { label, input } of group.tabs) {
						if (label.includes("Session Start vs. Current") && input && typeof input === "object" && "textDiffs" in input && Array.isArray(input.textDiffs)) {
							return input.textDiffs as vscode.TabInputTextDiff[];
						}
					}
				}
			});
			assert.deepEqual(inputs.map(input => input.modified.fsPath).sort(), [existingFile, helloFile].sort());
		} catch (error) {
			throw new Error(`${String(error)}; workbench: ${JSON.stringify(await workbench.nativeContext())}`, { cause: error });
		} finally {
			try {
				if (await workbench.isNativeControlVisible(`${expanded} h3.title`, "Changed Files")) {
					await workbench.useNativeControl(`${expanded} h3.title`, "Changed Files");
					await workbench.waitForNativeControl(`${collapsed} h3.title`, "Changed Files");
				}
			} finally {
				workbench.close();
				fs.rmSync(emptyDir, { recursive: true, force: true });
			}
		}
	});

	it("opens per-file changes from the selected Sessions row and aggregate diffs from every Review Changes placement", async () => {
		const root = fs.mkdtempSync(path.join(workspace, "native-changes-"));
		const first = path.join(root, "changed.txt");
		const second = path.join(root, "added.txt");
		fs.writeFileSync(first, ["original line", ""].join("\n"));
		const previous = new Set(sessionIds());
		const previousTabs = new Set(vscode.window.tabGroups.all.flatMap(group => group.tabs));
		const workbench = await Workbench.connect();
		let fixtureId: string | undefined;
		try {
			await vscode.commands.executeCommand("ompPilot.newSession", vscode.Uri.file(root));
			const selected = fixtureId = await waitFor("changed-files fixture was created", () => sessionIds().find(candidate => !previous.has(candidate)));
			const meta = await waitFor("changed-files fixture is ready", () => {
				const current = readMeta(selected);
				return current?.status === "idle" && current.permissionState?.status === "ready" ? current : undefined;
			});
			const title = "Native changed-files menu fixture";
			const initialTitle = `${title} before rename`;
			const tree = '.customview-tree [role="tree"][aria-label="Sessions"]';
			const rows = `${tree} [role="treeitem"]`;
			const labels = `${rows} .monaco-icon-name-container`;
			async function focusChangesRow(rowTitle = title): Promise<void> {
				await vscode.commands.executeCommand("ompPilot.sessions.focus");
				await workbench.waitForNativeControl(labels, rowTitle);
				await workbench.waitForNativeListSettled(tree);
			}
			async function openChangesMenu(rowTitle: string): Promise<void> {
				await focusChangesRow(rowTitle);
				await workbench.useNativeControl(labels, rowTitle, "right");
			}
			const { client } = await HostClient.connect(meta.socket, "e2e-native-changes");
			try {
				const changes = [["edit changed.txt original => edited", first], ["write added.txt created", second]] as const;
				for (const [message, file] of changes) {
					client.send({ t: "rpc", cmd: { id: `native-changes-${path.basename(file)}`, type: "prompt", message } });
					await client.next(`captured change for ${file}`, frame => frame.t === "change" && frame.change.files.some(change => change.path === file));
					await client.next("turn settled", frame => frame.t === "event" && frame.ev.type === "session_settled");
				}
				client.send({ t: "rename", title: initialTitle });
				await openChangesMenu(initialTitle);
				await workbench.assertNativeMenu(["Show Changed Files…"]);
				// Update the clicked row while its menu is open. The action must still carry this session's identity.
				client.send({ t: "rename", title });
				await workbench.waitForNativeControl(labels, title);
				await workbench.chooseNativeMenu("Show Changed Files…");
			} finally {
				client.close();
			}
			await workbench.pickByPlaceholder(`2 file(s) changed by "${title}"`, path.basename(first));
			const diff = await waitFor("selected file's start-versus-current diff", () => {
				const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
				return tab?.input instanceof vscode.TabInputTextDiff && tab.input.modified.fsPath === first ? tab : undefined;
			});
			assert.ok(diff.input instanceof vscode.TabInputTextDiff);
			assert.equal((await vscode.workspace.openTextDocument(diff.input.original)).getText(), "original line\n");
			assert.equal((await vscode.workspace.openTextDocument(diff.input.modified)).getText(), "edited line\n");
			await vscode.window.tabGroups.close(diff);
			async function assertAndCloseAggregateDiff(route: string): Promise<void> {
				const aggregateTitle = `Session Start vs. Current · ${title} (2 files)`;
				const expectedPaths = [first, second].sort();
				let observed: { title: string; paths: string[] }[] = [];
				const { tab, entries } = await waitFor(`complete two-file aggregate diff opened by ${route}`, () => {
					const candidates: { tab: vscode.Tab; entries: vscode.TabInputTextDiff[]; paths: string[] }[] = [];
					for (const group of vscode.window.tabGroups.all) {
						for (const tab of group.tabs) {
							const input = tab.input;
							if (tab.label.includes("Session Start vs. Current") && input && typeof input === "object" && "textDiffs" in input && Array.isArray(input.textDiffs)) {
								const entries = input.textDiffs as vscode.TabInputTextDiff[];
								candidates.push({ tab, entries, paths: entries.map(entry => entry.modified.fsPath) });
							}
						}
					}
					observed = candidates.map(candidate => ({ title: candidate.tab.label, paths: candidate.paths }));
					return candidates.find(candidate => candidate.tab.label === aggregateTitle && candidate.paths.length === expectedPaths.length &&
						candidate.paths.slice().sort().every((file, index) => file === expectedPaths[index]));
				}).catch((error: unknown) => {
					throw new Error(`${String(error)}; aggregate tabs: ${JSON.stringify(observed)}`, { cause: error });
				});
				assert.equal(tab.label, aggregateTitle, route);
				assert.deepEqual(entries.map(entry => entry.modified.fsPath).sort(), expectedPaths, route);
				for (const entry of entries) {
					const file = entry.modified.fsPath;
					const [before, after] = file === first ? ["original line\n", "edited line\n"] : ["", "created\n"];
					assert.equal((await vscode.workspace.openTextDocument(entry.original)).getText(), before, `${route}: ${file} before`);
					assert.equal((await vscode.workspace.openTextDocument(entry.modified)).getText(), after, `${route}: ${file} after`);
				}
				assert.ok(await vscode.window.tabGroups.close(tab), `could not close the aggregate diff from ${route}`);
				await waitFor(`aggregate diff from ${route} closed`, () =>
					vscode.window.tabGroups.all.every(group => !group.tabs.includes(tab)),
				);
			}
			async function pickReviewCommand(placeholder: string, label: string): Promise<void> {
				const desktop = await DevTools.connect();
				try {
					const selector = `.quick-input-widget input[placeholder$=${JSON.stringify(placeholder)}]`;
					await waitFor(`focused quick input “${placeholder}”`, async () => {
						const { result } = await desktop.request<{ result: { value?: boolean } }>("Runtime.evaluate", {
							expression: `(() => {
								const input = [...document.querySelectorAll(${JSON.stringify(selector)})].find(input => input.checkVisibility());
								if (!input) return false;
								input.focus();
								input.setSelectionRange(input.value.startsWith('>') ? 1 : 0, input.value.length);
								return document.activeElement === input;
							})()`,
							returnByValue: true,
						});
						return result.value === true;
					}, 7_000);
					await desktop.request("Input.insertText", { text: label });
					// Choose the exact command even if VS Code ranks a related command first.
					await workbench.pick(label);
				} finally {
					desktop.close();
				}
			}
			await openChangesMenu(title);
			await workbench.chooseNativeMenu("Review Changes");
			await assertAndCloseAggregateDiff("row context menu");

			await focusChangesRow();
			await workbench.useNativeControl(labels, title, "hover");
			await workbench.useNativeControl(`${rows}:hover .action-label`, "Review Changes");
			await assertAndCloseAggregateDiff("inline Sessions action");

			const sessionPicker = "Review changes of which session?";
			await vscode.commands.executeCommand("workbench.action.showCommands");
			await pickReviewCommand("Type the name of a command to run.", "OMP Pilot: Review Changes");
			await workbench.pickByPlaceholder(sessionPicker, title);
			await assertAndCloseAggregateDiff("Command Palette");

			await focusChangesRow();
			await workbench.pressPilotShortcut("p");
			await pickReviewCommand("omp: search every omp command", "Review Changes");
			await workbench.pickByPlaceholder(sessionPicker, title);
			await assertAndCloseAggregateDiff("Command Center");
		} finally {
			workbench.close();
			const stopped = fixtureId;
			if (stopped) {
				await stopFixtureSession(stopped);
				await waitFor("native changes fixture host exited", () => hostPids(stopped).length === 0);
			}
			const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab => !previousTabs.has(tab));
			if (tabs.length) await vscode.window.tabGroups.close(tabs);
			if (fixtureId) fs.rmSync(sessionDir(fixtureId), { recursive: true, force: true });
			fs.rmSync(root, { recursive: true, force: true });
			await vscode.commands.executeCommand("ompPilot.refresh");
		}
	});

	it("retired baseline Revert cannot change files", async () => {
		const { id, cwd } = await startChangedSession();
		const helloFile = path.join(cwd, "hello.txt");
		const existingFile = path.join(cwd, "existing.txt");
		const original = fs.readFileSync(existingFile);
		const created = fs.readFileSync(helloFile);
		await assert.rejects(Promise.resolve(vscode.commands.executeCommand("ompPilot.revertFile", id, existingFile)), /not found/i);
		assert.deepEqual(fs.readFileSync(existingFile), original);
		assert.deepEqual(fs.readFileSync(helloFile), created);
	});


	it("ompPilot.tasks.add/start/pause: the host runs queued tasks in order, also after a stopped session is edited on disk", async function () {
		this.timeout(120_000);
		const { id, pid: hostPid } = await startOwnedSession();
		const queueFile = path.join(sessionDir(id), "queue.json");
		assert.equal(readQueue(id)?.tasks.length ?? 0, 0, "fresh session already has queued tasks");
		const asked = await addTask(id, "echo one :: a; b");
		assert.equal(asked?.title, "New task", "ompPilot.tasks.add did not ask through window.showInputBox");
		await waitFor("first task in queue.json", () => readQueue(id)?.tasks.length === 1);
		await addTask(id, "echo two");
		const queued = await waitFor("two tasks in queue.json", () => {
			const q = readQueue(id);
			return q?.tasks.length === 2 ? q : undefined;
		});
		assert.deepEqual(
			queued.tasks.map(t => [t.title, t.status, t.subtasks.map(s => [s.title, s.done])]),
			[
				["echo one", "pending", [["a", false], ["b", false]]],
				["echo two", "pending", []],
			],
		);
		assert.equal(queued.autoRun, false, "a new queue must not auto-run");
		await sleep(1000); // negative check: the host's dispatch timer (400 ms) must not fire a paused queue
		assert.equal(queueState(id), "echo one:pending,echo two:pending", "tasks ran before omp.tasks.start");

		await vscode.commands.executeCommand("ompPilot.tasks.start", id);
		const done = await waitFor(
			"both tasks done",
			() => {
				const q = readQueue(id);
				return q?.tasks.length === 2 && q.tasks.every(t => t.status === "done") ? q : undefined;
			},
			30_000,
		);
		const [one, two] = done.tasks;
		assert.ok(one.startedAt && one.finishedAt && two.startedAt && two.finishedAt, "missing start/finish timestamps");
		assert.ok(one.finishedAt <= two.startedAt, "second task started before the first finished");
		assert.deepEqual(
			one.subtasks.map(s => s.done),
			[true, true],
		);
		assert.equal(one.summary, "one");
		assert.equal(two.summary, "two");
		await waitFor("meta.queue summary 2/2 auto-run, idle", () => {
			const m = readMeta(id);
			return m?.status === "idle" && JSON.stringify(m.queue) === JSON.stringify({ pending: 0, running: 0, done: 2, total: 2, autoRun: true });
		});
		{
			const { client, snapshot } = await HostClient.connect(readMeta(id)?.socket ?? "", "e2e-desktop");
			client.close();
			const texts = JSON.stringify(snapshot.messages);
			assert.ok(texts.indexOf("[Task 1/2 from the queue] echo one") >= 0, "omp never got task 1");
			assert.ok(texts.indexOf("[Task 2/2 from the queue] echo two") > texts.indexOf("[Task 1/2 from the queue] echo one"), "task 2 not sent after task 1");
		}

		await vscode.commands.executeCommand("ompPilot.tasks.pause", id);
		await waitFor("paused: autoRun off in queue.json and meta", () => readQueue(id)?.autoRun === false && readMeta(id)?.queue?.autoRun === false);

		// Stopped session: the extension edits queue.json (and meta.queue) itself.
		await stopFixtureSession(id);
		await waitFor("meta stopped", () => readMeta(id)?.status === "stopped");
		await waitFor("host exited", () => !pidAlive(hostPid) && hostPids(id).length === 0, 15_000);
		await vscode.commands.executeCommand("ompPilot.refresh");
		const rawBefore = fs.readFileSync(queueFile, "utf8");
		await addTask(id, "echo three");
		assert.notEqual(fs.readFileSync(queueFile, "utf8"), rawBefore, "queue.json of the stopped session unchanged");
		assert.equal(queueState(id), "echo one:done,echo two:done,echo three:pending");
		const stoppedMeta = readMeta(id);
		assert.equal(stoppedMeta?.status, "stopped");
		assert.deepEqual(stoppedMeta?.queue, { pending: 1, running: 0, done: 2, total: 3, autoRun: false });
		assert.deepEqual(hostPids(id), [], "editing a stopped queue launched a host");

		await vscode.commands.executeCommand("ompPilot.tasks.start", id);
		const resumed = await waitFor("ompPilot.tasks.start resumed the session", () => {
			const m = readMeta(id);
			return m && m.status !== "stopped" && m.pid !== hostPid && pidAlive(m.pid) ? m : undefined;
		});
		assertDetached(resumed.pid);
		const resumedQueue = await waitFor(
			"third task done after resume",
			() => {
				const q = readQueue(id);
				return q?.tasks[2]?.status === "done" ? q : undefined;
			},
			30_000,
		);
		assert.equal(queueState(id), "echo one:done,echo two:done,echo three:done");
		assert.ok((resumedQueue.tasks[2].startedAt ?? 0) > (two.finishedAt ?? Infinity), "task 3 did not run after the resume");
		assert.equal(resumedQueue.tasks[2].summary, "three");
		await waitFor("meta.queue summary 3/3, idle", () => {
			const m = readMeta(id);
			return m?.status === "idle" && JSON.stringify(m.queue) === JSON.stringify({ pending: 0, running: 0, done: 3, total: 3, autoRun: true });
		});
	});

	it("ompPilot.tasks.markDone/markPending/skip/moveUp/moveDown/delete edit the queue through task nodes", async function () {
		this.timeout(40_000);
		const { id } = await startOwnedSession();
		// Use completed runs with real timestamps, summaries and subtasks for the re-open action.
		for (const task of ["echo one :: a; b", "echo two", "echo three"]) await addTask(id, task);
		await vscode.commands.executeCommand("ompPilot.tasks.start", id);
		await waitFor("three completed tasks to edit", () => queueState(id) === "echo one:done,echo two:done,echo three:done");
		const completed = readQueue(id)?.tasks[0];
		assert.ok(completed?.startedAt && completed.finishedAt && completed.summary, "fixture did not record the first task's run");
		await vscode.commands.executeCommand("ompPilot.tasks.pause", id);
		await waitFor("autoRun off", () => readQueue(id)?.autoRun === false && readMeta(id)?.status === "idle");
		const node = (index: number) => {
			const task = readQueue(id)?.tasks[index];
			assert.ok(task, `no task at ${index}`);
			return { kind: "task", sessionId: id, task, index };
		};
		const run = async (command: string, index: number, expect: string) => {
			await vscode.commands.executeCommand(command, node(index));
			await waitFor(`${command}(${index}) → ${expect}`, () => queueState(id) === expect, 10_000);
		};
		assert.equal(queueState(id), "echo one:done,echo two:done,echo three:done");

		await run("ompPilot.tasks.markPending", 0, "echo one:pending,echo two:done,echo three:done");
		const reopened = readQueue(id)?.tasks[0];
		assert.deepEqual([reopened?.startedAt, reopened?.finishedAt, reopened?.summary], [undefined, undefined, undefined]);
		await sleep(1500); // negative check: no dispatch (400–800 ms timer) while paused
		assert.equal(readQueue(id)?.tasks[0].status, "pending", "paused queue re-ran a task marked pending");
		assert.equal(readMeta(id)?.status, "idle");

		await run("ompPilot.tasks.skip", 0, "echo one:skipped,echo two:done,echo three:done");
		await run("ompPilot.tasks.markDone", 0, "echo one:done,echo two:done,echo three:done");
		assert.ok(readQueue(id)?.tasks[0].subtasks.every(s => s.done));
		await run("ompPilot.tasks.moveDown", 0, "echo two:done,echo one:done,echo three:done");
		await run("ompPilot.tasks.moveUp", 2, "echo two:done,echo three:done,echo one:done");
		await run("ompPilot.tasks.delete", 0, "echo three:done,echo one:done");
		await waitFor("meta.queue after edits", () => JSON.stringify(readMeta(id)?.queue) === JSON.stringify({ pending: 0, running: 0, done: 2, total: 2, autoRun: false }));
	});


	const noMatchingSession = "Start an omp session for this repository first.";

	async function reviewCheckout(checkout: string, expectedInfo?: string): Promise<void> {
		// Direct sends report rejection by notification, not by rejecting executeCommand.
		const { showInformationMessage, showWarningMessage, showErrorMessage } = vscode.window;
		const notices: string[] = [];
		const capture = (level: string) => async (message: string) => { notices.push(`${level}: ${message}`); };
		try {
			Object.assign(vscode.window, { showInformationMessage: capture("info"), showWarningMessage: capture("warning"), showErrorMessage: capture("error") });
			await vscode.commands.executeCommand("ompPilot.scm.review", { rootUri: vscode.Uri.file(checkout) });
		} finally {
			Object.assign(vscode.window, { showInformationMessage, showWarningMessage, showErrorMessage });
		}
		assert.deepEqual(notices, expectedInfo ? [`info: ${expectedInfo}`] : [], `SCM review for ${checkout}: ${JSON.stringify(notices)}`);
	}

	it("ompPilot.scm.review sends the review prompt to the repository's session", async function () {
		// Startup, two observer connections, delivery-state and prompt RPCs, then both status edges.
		this.timeout(300_000);
		assert.ok(fs.existsSync(path.join(workspace, ".git")), "workspace is not a git repository");
		const meta = await startOwnedSession();
		await waitForIdleWindowHost(meta);
		// Subscribe before dispatch: the observer buffers both edges even if the command finishes last.
		const { client } = await HostClient.connect(meta.socket, "e2e-desktop");
		try {
			await reviewCheckout(workspace);
			await client.next("working meta", m => m.t === "meta" && m.meta.status === "working");
			await client.next("idle meta", m => m.t === "meta" && m.meta.status === "idle");
		} finally {
			client.close();
		}
		const { client: c2, snapshot } = await HostClient.connect(meta.socket, "e2e-desktop");
		c2.close();
		assert.ok(JSON.stringify(snapshot.messages).includes("Review the uncommitted changes in this repository"), "review prompt not in the transcript");
	});

	it("ompPilot.scm.review does not send an unmatched checkout's prompt to the last-active session", async function () {
		this.timeout(360_000);
		const previous = new Set(sessionIds());
		const previousTabs = new Set(vscode.window.tabGroups.all.flatMap(group => group.tabs));
		const repo = fs.mkdtempSync(path.join(path.dirname(workspace), "scm-review-"));
		const nested = path.join(workspace, path.basename(repo));
		const subdir = fs.mkdtempSync(path.join(workspace, "scm-cwd-"));
		const alias = path.join(repo, "session-cwd");
		let linked = false;
		let session: string | undefined;
		let client: HostClient | undefined;
		try {
			await gitOk(repo, ["init", "--quiet"]);
			// Sharing the workspace's Git storage does not make this the same checkout.
			await gitOk(workspace, ["worktree", "add", "--quiet", "--detach", nested, "HEAD"]);
			linked = true;
			for (const checkout of [repo, nested]) {
				fs.writeFileSync(path.join(checkout, "review.txt"), ["Staged change to review", ""].join("\n"));
				await gitOk(checkout, ["add", "--", "review.txt"]);
			}
			// Git sees the workspace checkout from this physical cwd, not the repository containing the symlink.
			fs.symlinkSync(subdir, alias, "junction");
			await vscode.commands.executeCommand("ompPilot.newSession", alias);
			const active = session = await waitFor("new SCM review session", () => sessionIds().find(candidate => !previous.has(candidate)));
			const meta = await waitFor("SCM review session ready", () => {
				const current = readMeta(active);
				return current?.ompPid && current.status === "idle" && current.permissionState?.status === "ready" ? current : undefined;
			});
			await vscode.commands.executeCommand("ompPilot.openInEditor", active);
			await waitFor("workspace session is the active chat", () => {
				const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
				return tab?.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith("ompPilot.chat")
					&& !previousTabs.has(tab) && tab.label === meta.title;
			});
			await waitForIdleWindowHost(meta);
			({ client } = await HostClient.connect(meta.socket, "e2e-scm-review"));
			// fake-omp logs the prompt before acknowledging it; the awaited command is the barrier.
			const promptCount = () => fs.readFileSync(fakeLog, "utf8").split("\n").reduce((count, line) => {
				if (!line) return count;
				const { kind, pid, cmd } = JSON.parse(line) as { kind: string; pid: number; cmd?: OmpFrame };
				return kind === "cmd" && pid === meta.ompPid && cmd?.type === "prompt" ? count + 1 : count;
			}, 0);
			const before = promptCount();
			for (const checkout of [repo, nested, path.join(workspace, "missing-checkout")]) {
				await reviewCheckout(checkout, noMatchingSession);
				assert.equal(promptCount(), before, `review for ${checkout} reached the last-active workspace session`);
			}
			await reviewCheckout(workspace);
			assert.equal(promptCount(), before + 1, "review for the matching checkout did not reach its session");
			fs.unlinkSync(alias);
			fs.symlinkSync(repo, alias, "junction");
			await reviewCheckout(repo, noMatchingSession);
			assert.equal(promptCount(), before + 1, "retargeting the launch path changed the destination of SCM prompts");
		} finally {
			try {
				const stopped = session;
				if (stopped) {
					await stopAndClose(stopped, client);
					await waitFor("SCM review fixture host exited", () => hostPids(stopped).length === 0);
				}
				const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab =>
					!previousTabs.has(tab) && tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith("ompPilot.chat"));
				if (tabs.length) await vscode.window.tabGroups.close(tabs);
			} finally {
				try {
					if (linked) await gitOk(workspace, ["worktree", "remove", "--force", nested]);
				} finally {
					fs.rmSync(repo, { recursive: true, force: true });
					fs.rmSync(subdir, { recursive: true, force: true });
				}
			}
		}
	});

	it("a second host for a running session refuses to start", async function () {
		this.timeout(30_000);
		const { id, pid: hostPid, ompPid } = await startOwnedSession();
		assert.deepEqual(hostPids(id), [hostPid]);
		await vscode.commands.executeCommand("ompPilot.resumeSession", id);
		await sleep(1000); // negative check: a (daemonized) second host would appear within this window
		assert.deepEqual(hostPids(id), [hostPid], "ompPilot.resumeSession on a running session started another host");

		// Bypass the extension's guard, as a second window racing to resume would.
		const ext = vscode.extensions.getExtension(EXTENSION_ID);
		assert.ok(ext);
		const omp = vscode.workspace.getConfiguration("ompPilot").get<string>("path") ?? "";
		const dup = spawn(process.execPath, [path.join(ext.extensionPath, "out", "host.js"), "--id", id, "--cwd", workspace, "--omp", omp], {
			stdio: ["ignore", "ignore", "pipe"],
			env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
		});
		let refusal = "";
		dup.stderr?.on("data", chunk => { refusal += String(chunk); });
		// Watchdog only: a refusing host exits at once; a second real host would never exit.
		const watchdog = setTimeout(() => dup.kill("SIGKILL"), 10_000);
		const [code] = (await once(dup, "exit")) as [number | null];
		clearTimeout(watchdog);
		assert.equal(code, 0, "duplicate host did not exit cleanly");
		assert.deepEqual(hostPids(id), [hostPid], "two hosts for one session");
		assert.match(refusal, new RegExp(`another host is already running for this session: ${hostPid}`));
		const meta = readMeta(id);
		assert.equal(meta?.pid, hostPid, "duplicate host overwrote meta.json");
		assert.notEqual(meta?.status, "stopped");
		assert.ok(pidAlive(ompPid), "duplicate host disturbed omp");
		const { client } = await HostClient.connect(meta?.socket ?? "", "e2e-desktop");
		client.close();
	});

	it("a chat panel whose host socket is missing does not throw in the extension host", async function () {
		this.timeout(20_000);
		// A live-looking session (pid = this process) without a socket, like the window between a
		// resumed host writing meta.json ("starting") and listening: the panel's reconnect loop
		// must treat ENOENT as "not up yet" instead of raising an uncaught exception.
		const ghost = `e2eghost${Date.now().toString(36)}`;
		const dir = sessionDir(ghost);
		const metaFile = path.join(dir, "meta.json");
		fs.mkdirSync(dir, { recursive: true });
		const meta: SessionMeta = { id: ghost, cwd: workspace, title: "ghost", status: "idle", pid: process.pid, socket: path.join(dir, "s.sock"), createdAt: Date.now(), updatedAt: Date.now(), changedFiles: 0 };
		fs.writeFileSync(metaFile, JSON.stringify(meta));
		const uncaught: string[] = [];
		const onUncaught = (err: Error) => uncaught.push(err.message);
		process.on("uncaughtException", onUncaught);
		try {
			await vscode.commands.executeCommand("ompPilot.refresh");
			await vscode.commands.executeCommand("ompPilot.openSession", ghost);
			await sleep(1500); // the panel retries after ~250 and ~750 ms
			assert.deepEqual(uncaught, [], "src/ext/client.ts: readline re-emits the socket's connect error with no listener");
		} finally {
			process.off("uncaughtException", onUncaught);
			fs.writeFileSync(metaFile, JSON.stringify({ ...meta, status: "stopped", updatedAt: Date.now() }));
			await vscode.commands.executeCommand("ompPilot.refresh");
			const tabs = vscode.window.tabGroups.all.flatMap(g => g.tabs).filter(t => t.input instanceof vscode.TabInputWebview && t.label === "ghost");
			await vscode.window.tabGroups.close(tabs);
			fs.rmSync(dir, { recursive: true, force: true });
			await vscode.commands.executeCommand("ompPilot.refresh");
		}
	});

	it("reports an RPC delivery failure and resumes without replaying the interrupted prompt", async function () {
		this.timeout(90_000);
		const prompt = "rpc-delivery-failure";
		const { id, cwd, ompPid } = await startOwnedSession({ isolateFiles: true });
		assert.ok(ompPid);
		await vscode.commands.executeCommand("ompPilot.openInEditor", id);
		const workbench = await Workbench.connect({ cwd });
		try {
			await workbench.sendComposerMessage(prompt);
			await workbench.waitForWebview("live acknowledgement error with a way to stop the session", `
				const banner = doc.querySelector('.banner');
				const stop = [...banner?.querySelectorAll('vscode-button') ?? []].find(button => button.textContent === 'Stop session');
				return banner?.checkVisibility() && /acknowledgement/i.test(banner.textContent)
					&& banner.textContent.includes('Prompts and queued work are blocked') && !banner.textContent.includes('ENOENT')
					&& stop?.checkVisibility() && !stop.disabled;
			`, true);
			await workbench.activateChatControl("vscode-textarea.input", "Message omp");
			await workbench.insertText("a draft while policy is blocked");
			await workbench.waitForWebview("policy blocks both direct Send and Send options for a nonempty draft", `
				const input = doc.querySelector('vscode-textarea.input');
				const send = doc.querySelector('vscode-button.send');
				const options = doc.querySelector('vscode-button.send-options');
				return input?.value.includes('a draft while policy is blocked') && send?.checkVisibility() && send.disabled
					&& options?.checkVisibility() && options.disabled && options.getAttribute('aria-expanded') === 'false';
			`, true);

			fs.writeFileSync(path.join(cwd, ".release-rpc-failure"), "", { flag: "wx" });
			const stopped = await waitFor("failed session persisted as stopped", () => {
				const current = readMeta(id);
				return current?.status === "stopped" ? current : undefined;
			});
			assert.match(stopped.exitReason ?? "", /RPC output delivery failed/);
			assert.equal(stopped.exitCode, 1);
			await workbench.waitForWebview("stopped chat shows the saved delivery failure, not the policy error", `
				const banner = doc.querySelector('.banner');
				const input = doc.querySelector('vscode-textarea.input');
				return banner?.checkVisibility() && banner.textContent.includes(${JSON.stringify(stopped.exitReason)})
					&& !/acknowledgement|ENOENT/.test(banner.textContent)
					&& input?.shadowRoot?.querySelector('textarea')?.disabled === true;
			`, true);

			await workbench.activateChatControl(".banner vscode-button", "Resume");
			const resumed = await waitFor("fresh session run acknowledges the policy", () => {
				const current = readMeta(id);
				return current?.ompPid && current.ompPid !== ompPid && current.status === "idle"
					&& current.permissionState?.status === "ready" ? current : undefined;
			});
			assert.equal(resumed.exitReason, undefined);
			assert.deepEqual(resumed.lastFailure, { reason: stopped.exitReason, code: 1 });
			await workbench.waitForWebview("resumed chat is ready without a stale failure", `
				const input = doc.querySelector('vscode-textarea.input');
				const options = doc.querySelector('vscode-button.send-options[aria-label="Send options"]');
				return input?.checkVisibility() && input.shadowRoot?.querySelector('textarea')?.disabled === false
					&& options?.checkVisibility() && !options.disabled
					&& doc.querySelector('.footer [data-activity="ready"]')?.checkVisibility()
					&& !doc.querySelector('.banner')?.checkVisibility()
					&& ![...doc.querySelectorAll('.transcript .notice')].some(notice => /policy unavailable|RPC output delivery failed/i.test(notice.textContent));
			`, true);
			// A completed new turn confirms the fresh native process is accepting work.
			const reply = "Ready after RPC recovery";
			await workbench.sendComposerMessage(`echo ${reply}`);
			await workbench.waitForRestoredAssistant(reply);
			await workbench.waitForRootActivity("ready");
			const interrupted = fs.readFileSync(fakeLog, "utf8").split("\n").filter(Boolean)
				.map(line => JSON.parse(line) as { kind: string; pid: number; cmd?: OmpFrame })
				.filter(entry => entry.kind === "cmd" && (entry.pid === ompPid || entry.pid === resumed.ompPid)
					&& entry.cmd?.type === "prompt" && entry.cmd.message === prompt);
			assert.deepEqual(interrupted.map(entry => entry.pid), [ompPid], "the interrupted prompt was replayed");
		} finally {
			workbench.close();
		}
	});

	it("opens recorded review from a new worktree and restores only on supported hosts", async function () {
		this.timeout(160_000);
		const existing = sessionIds().sort();
		const worktrees = await gitOk(workspace, ["worktree", "list", "--porcelain"]);
		const chatTitle = "Desktop recorded review";
		const workbench = await Workbench.connect(chatTitle);
		const step = (n: number) => `New session in a git worktree (${n}/${recordedRestorePlatformSupported ? 4 : 3})`;
		async function runWizard(optIn: boolean): Promise<void> {
			const command = vscode.commands.executeCommand("ompPilot.newWorktreeSession", workspace);
			await workbench.quickInput(step(1), { text: chatTitle });
			await workbench.quickInput(step(2), { key: "Enter" });
			await workbench.pick("Just open the chat");
			if (recordedRestorePlatformSupported) {
				if (optIn) await workbench.pick("Enable recorded restore");
				else await workbench.quickInput(step(4), { key: "Escape", focusedItem: "Review only" });
			}
			await command;
		}
		let createdId: string | undefined;
		let anchorUri: vscode.Uri | undefined;
		let fileUri: vscode.Uri | undefined;
		let live: vscode.TextDocument | undefined;
		let stage = "new worktree wizard and review import";
		try {
			await joinEditorGroups();
			// An empty group is reused for Beside; keep it occupied without replacing an existing preview.
			if (!vscode.window.tabGroups.activeTabGroup.tabs.length) {
				anchorUri = vscode.Uri.file(existingFile);
				await vscode.window.showTextDocument(anchorUri, { viewColumn: vscode.ViewColumn.One, preview: false });
			}
			if (recordedRestorePlatformSupported) {
				await runWizard(false);
				assert.deepEqual(sessionIds().sort(), existing, "canceling opt-in started a session");
				assert.equal(await gitOk(workspace, ["worktree", "list", "--porcelain"]), worktrees, "canceling opt-in created a checkout");
			}
			await runWizard(true);
			const reviewId = createdId = await waitFor("new managed worktree session", () => sessionIds().find(s => !existing.includes(s)));
			const meta = await waitFor("managed review host ready and bound to its transcript", () => {
				const m = readMeta(reviewId);
				return m?.status === "idle" && m.permissionState?.status === "ready" && m.ompSessionFile ? m : undefined;
			});
			assert.equal(meta.reviewRestore, recordedRestorePlatformSupported ? true : undefined);
			assert.ok(meta.ompSessionFile);
			const checkout = meta.cwd;
			const file = path.join(fs.realpathSync.native(checkout), "review-desktop.txt");
			const uri = fileUri = vscode.Uri.file(file);
			await waitFor("review panel attached", () => (readMeta(reviewId)?.viewers ?? 0) === 1);
			stage = "new worktree chat initialization";
			await waitFor("new worktree chat selected in the second split", () => {
				const tab = vscode.window.tabGroups.all.find(group => group.viewColumn === vscode.ViewColumn.Two)?.activeTab;
				return tab?.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith("ompPilot.chat") && tab.label === chatTitle;
			});
			// The wizard can leave the other split active. Exercise that layout rather than depending on autofocus.
			await vscode.commands.executeCommand("workbench.action.focusFirstEditorGroup");
			await workbench.waitForWebview("new worktree chat renders the ready composer", `
				const cwd = doc.querySelector('.header .cwd');
				const input = doc.querySelector('vscode-textarea.input');
				return cwd?.textContent === ${JSON.stringify(checkout.replace(os.homedir(), "~"))} && input?.checkVisibility()
					&& input.shadowRoot?.querySelector('textarea')?.disabled === false
					&& !!doc.querySelector('.footer [data-activity="ready"]')?.checkVisibility();
			`, true);
			writeNativeReviewFixture(meta.ompSessionFile, file);
			const row = await waitFor("native journal fixture imported", () => new ReviewJournal(sessionDir(reviewId), checkout).update().entries.find(entry => entry.path === file && entry.available));

			const pickActions = async (...labels: string[]) => {
				const command = vscode.commands.executeCommand("ompPilot.reviewRecordedChanges", reviewId);
				for (const label of [path.basename(file), ...labels]) await workbench.pick(label);
				await command;
			};
			const chooseRecordedAction = (label: string, restoreAvailable = true) =>
				workbench.pickByPlaceholder(restoreAvailable ? "Choose a file or hunk action" : "Recorded evidence — restore unavailable", label);
			const snapshotTitle = (kind: string) => `${path.basename(file)} — ${kind} · ${row.id}`;
			const compare = (open: () => Promise<void>) => assertActiveSnapshotDiff(workbench, file, snapshotTitle("Recorded Change"),
				[reviewBefore, reviewAfter], ["recorded-before", "recorded-after"], open);
			stage = "command palette recorded compare";
			await workbench.bringToFront();
			await workbench.activateChatControl("vscode-textarea.input", "Message omp");
			await workbench.waitForComposerFocus();
			await compare(async () => {
				await workbench.choosePilotCommand("Review Recorded Changes…", "palette");
				await workbench.pickByPlaceholder("Review recorded changes from which session?", meta.title);
				await workbench.pickByPlaceholder("Select a recorded change", path.basename(file));
				await chooseRecordedAction("Compare Recorded Change", recordedRestorePlatformSupported);
			});
			stage = "Sessions context menu recorded compare";
			const sessionRows = '.customview-tree [role="tree"][aria-label="Sessions"]';
			await compare(async () => {
				await vscode.commands.executeCommand("ompPilot.sessions.focus");
				await workbench.waitForNativeControl(`${sessionRows} [role="treeitem"] .monaco-icon-name-container`, meta.title);
				await workbench.waitForNativeListSettled(sessionRows);
				await workbench.useNativeControl(`${sessionRows} [role="treeitem"] .monaco-icon-name-container`, meta.title, "right");
				await workbench.chooseNativeMenu("Review Recorded Changes…");
				await workbench.pickByPlaceholder("Select a recorded change", path.basename(file));
				await chooseRecordedAction("Compare Recorded Change", recordedRestorePlatformSupported);
			});
			stage = "open the recorded file at the first hunk";
			await pickActions("Open File");
			const editor = await waitFor("active normal editor at the first recorded hunk", () => {
				const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
				const active = vscode.window.activeTextEditor;
				return input instanceof vscode.TabInputText && input.uri.toString() === uri.toString() && active?.document.uri.toString() === uri.toString() ? active : undefined;
			});
			assert.ok(editor.selection.active.isEqual(new vscode.Position(1, 0)), `first hunk anchor was ${editor.selection.active.line}:${editor.selection.active.character}`);
			const document = live = editor.document;
			assert.equal(document.getText(), reviewAfter);
			assert.equal(document.isDirty, false);
			assert.equal(vscode.workspace.getConfiguration("files", uri).get("autoSave"), "off");
			if (!recordedRestorePlatformSupported) return;
			stage = "cancel and reject confirmation of the canceled hunk preview";
			await workbench.prepareNotification();
			await pickActions("Hunk 1 of 3 — Replacement", "Restore Hunk…");
			await workbench.waitForNotification("Inspect the restore preview. Nothing has been changed.");
			await workbench.choosePilotCommand("Cancel Recorded Restore", "palette");
			await workbench.prepareNotification();
			await workbench.choosePilotCommand("Confirm Recorded Restore…", "palette");
			await workbench.waitForNotification("No active, current recorded restore preview. Open the preview or select Restore again.");
			assert.equal(document.getText(), reviewAfter);
			assert.equal(document.isDirty, false);

			const restore = async (title: string, next: string, detail: string, restoredLabel: string, ...actions: string[]) => {
				stage = `restore preview ${title}`;
				const previous = document.getText();
				const version = document.version;
				const dirty = document.isDirty;
				await assertActiveSnapshotDiff(workbench, file, snapshotTitle(title), [previous, next],
					["restore-preview-current", "restore-preview-proposed"], () => pickActions(...actions));
				assert.equal(document.getText(), previous, "preview changed the live text before confirmation");
				assert.equal(document.version, version);
				assert.equal(document.isDirty, dirty);
				assert.equal(fs.readFileSync(file, "utf8"), reviewAfter);
				await workbench.prepareNotification();
				await workbench.choosePilotCommand("Confirm Recorded Restore…", "palette");
				await workbench.confirm("Restore in Editor", `${detail}. This edits the live editor and does not save the file.`);
				await workbench.waitForNotification(`${path.basename(file)} — Restored ${restoredLabel} in editor; not saved by Pilot.`);
				await waitFor("confirmed restore applied to the live editor", () => document.getText() === next);
				assert.equal(document.version, version + 1, "restore should perform one native editor edit");
				assert.equal(document.isDirty, true);
				assert.equal(fs.readFileSync(file, "utf8"), reviewAfter, "restore unexpectedly saved or wrote to disk");
			};
			const afterOne = reviewAfter.replace("one new\n", "one old\none returned\n");
			const afterTwo = afterOne.replace("two new\n", "two old\n");
			const hunkScope = "only this hunk; other hunks will be left unchanged";
			await restore("Preview Restore Hunk 1 (line 2)", afterOne, hunkScope, "Hunk 1 (line 2)", "Hunk 1 of 3 — Replacement", "Restore Hunk…");
			// The first edit added a line; the second hunk must now resolve one line later in the same dirty model.
			await restore("Preview Restore Hunk 2 (line 5)", afterTwo, hunkScope, "Hunk 2 (line 5)", "Hunk 2 of 3 — Replacement", "Restore Hunk…");
			stage = "mark the third hunk reviewed";
			const markedAt = document.version;
			await pickActions("Hunk 3 of 3 — Replacement", "Mark Hunk Reviewed");
			await waitFor("third hunk recorded as Reviewed", () => new ReviewJournal(sessionDir(reviewId), checkout).update().entries.find(entry => entry.id === row.id)?.reviewedHunks.includes("v1:2"));
			assert.equal(document.version, markedAt, "Reviewed edited the live text");
			assert.equal(document.getText(), afterTwo);
			assert.equal(fs.readFileSync(file, "utf8"), reviewAfter, "Reviewed wrote to disk");

			await restore("Preview Restore File", reviewBefore, "the entire recorded before, including Reviewed hunks", "File", "Restore File…");
			stage = "recorded compare with a dirty restored editor";
			await compare(async () => {
				const dirtyCompare = vscode.commands.executeCommand("ompPilot.reviewRecordedChanges", reviewId);
				await workbench.pickByPlaceholder("Select a recorded change", path.basename(file));
				await chooseRecordedAction("Compare Recorded Change", false);
				await dirtyCompare;
			});
			assert.equal(document.getText(), reviewBefore, "recorded compare used or changed the dirty editor");
			assert.equal(document.isDirty, true);
			assert.equal(fs.readFileSync(file, "utf8"), reviewAfter);
			stage = "recorded compare after disabling restore";
			await workbench.prepareNotification();
			await workbench.choosePilotCommand("Disable Recorded Restore for Session…", "palette");
			await workbench.pickByPlaceholder("Disable recorded restore in which session?", meta.title);
			await workbench.confirm("Disable Recorded Restore", "Permanently disable recorded restore for this session?");
			await workbench.waitForNotification("Recorded restore disabled for this session. Recorded evidence is unchanged.");
			await compare(async () => {
				const review = vscode.commands.executeCommand("ompPilot.reviewRecordedChanges", reviewId);
				await workbench.pickByPlaceholder("Select a recorded change", path.basename(file));
				const options = '.quick-input-widget .quick-input-list .label-name';
				await workbench.waitForNativeControl(options, "Compare Recorded Change");
				await workbench.waitForNativeControl(options, "Restore File…", false);
				await chooseRecordedAction("Compare Recorded Change", false);
				await review;
			});
			assert.equal(document.getText(), reviewBefore);
			assert.equal(fs.readFileSync(file, "utf8"), reviewAfter);
		} catch (error) {
			const state = (() => {
				try {
					return reviewFailureState(createdId, fileUri?.fsPath);
				} catch (diagnosticError) {
					return String(diagnosticError);
				}
			})();
			const workbenchState = await workbench.nativeContext().catch((diagnosticError: unknown) => String(diagnosticError));
			throw new Error(`${stage}: ${String(error)}; state: ${JSON.stringify(state)}; workbench: ${JSON.stringify(workbenchState)}`, { cause: error });
		} finally {
			try {
				await vscode.commands.executeCommand("ompPilot.cancelRecordedRestore");
				if (live?.isDirty) {
					await vscode.window.showTextDocument(live, { preview: false });
					await vscode.commands.executeCommand("workbench.action.files.revert");
				}
				const uri = fileUri;
				const title = createdId ? readMeta(createdId)?.title : undefined;
				const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab => {
					const input = tab.input;
					if (anchorUri && input instanceof vscode.TabInputText && input.uri.toString() === anchorUri.toString()) return true;
					return (input instanceof vscode.TabInputWebview && tab.label === title) || !!uri && (
						(input instanceof vscode.TabInputText && input.uri.toString() === uri.toString()) || (input instanceof vscode.TabInputTextDiff && input.modified.path === uri.path)
					);
				});
				if (tabs.length) await vscode.window.tabGroups.close(tabs);
			} finally {
				workbench.close();
				const reviewId = createdId;
				if (reviewId) {
					await stopFixtureSession(reviewId);
					await waitFor("managed review host and OMP stopped", () => {
						const m = readMeta(reviewId);
						return m?.status === "stopped" && !pidAlive(m.pid) && !pidAlive(m.ompPid);
					});
				}
			}
		}
	});

	it("animates the native Sessions and Tasks icons only while the queued prompt is active", async function () {
		this.timeout(90_000);
		await joinEditorGroups();
		const title = "Native tree spinner fixture";
		const { id: session, socket } = await startOwnedSession();
		// The fake tool keeps running until we abort after observing both trees; the long delay is only a backstop.
		const task = "slow 120000";
		const workbench = await Workbench.connect();
		const checkIcons = async (spinning: boolean) => {
			await vscode.commands.executeCommand("ompPilot.sessions.focus");
			await vscode.commands.executeCommand("list.focusFirst");
			await workbench.waitForTreeIcons("Sessions", [title], spinning);
			await vscode.commands.executeCommand("ompPilot.tasks.focus");
			await vscode.commands.executeCommand("list.focusFirst");
			await workbench.waitForTreeIcons("Tasks", [title, task], spinning);
		};
		try {
			const { client } = await HostClient.connect(socket, "e2e-tree-spinners");
			try {
				client.send({ t: "rename", title });
				await waitFor("named spinner session", () => readMeta(session)?.title === title);
				try {
					client.send({ t: "queue", ops: [{ op: "add", title: task }, { op: "run" }] });
					await client.next("fake queued tool running", m => m.t === "event" && m.ev.type === "tool_execution_update");
					await checkIcons(true);
				} finally {
					client.send({ t: "rpc", cmd: { id: "stop-spinner-task", type: "abort" } });
				}
				await waitFor("queued prompt interrupted and session idle", () => readMeta(session)?.status === "idle" && readQueue(session)?.tasks.some(t => t.title === task && t.status === "pending"));
				await checkIcons(false);
			} finally {
				client.close();
			}
		} finally {
			workbench.close();
		}
	});

	it("submits and dismisses an OMP 19.1 ask form and restores both history outcomes", async () => {
		const previous = new Set(sessionIds());
		const fixture = fs.mkdtempSync(path.join(workspace, "form-history-"));
		await vscode.commands.executeCommand("ompPilot.newSession", fixture);
		const formSession = await waitFor("new form session", () => sessionIds().find(session => !previous.has(session)));
		let client: HostClient | undefined;
		let workbench: Workbench | undefined;
		try {
			const meta = await waitFor("form session ready", () => {
				const current = readMeta(formSession);
				return current?.status === "idle" && current.permissionState?.status === "ready" ? current : undefined;
			});
			const { client: formClient } = await HostClient.connect(meta.socket, "e2e-form");
			client = formClient;
			workbench = await Workbench.connect({ cwd: fixture });
			const present = async (promptId: string, message: string, timeout?: number): Promise<string> => {
				formClient.send({ t: "rpc", cmd: { type: "prompt", id: promptId, message } });
				const request = await formClient.next("OMP form request", m => m.t === "event" && m.ev.type === "extension_ui_request" && m.ev.method === "form");
				assert.ok(request.t === "event" && typeof request.ev.id === "string");
				assert.equal(request.ev.timeout, timeout);
				return request.ev.id;
			};
			const settled = async (promptId: string, status: "completed" | "aborted"): Promise<void> => {
				const result = await formClient.next("form prompt result", m => m.t === "event" && m.ev.type === "prompt_result"
					&& typeof m.ev.id === "string" && m.ev.id.endsWith(`:${promptId}`));
				assert.ok(result.t === "event");
				assert.equal(result.ev.status, status);
			};

			const submitted = await present("submit-form", "ask-form with-timeout", 120_000);
			await workbench.waitForQuestions(1, 1);
			await workbench.clickQuestionsControl("Questions (1)");
			await workbench.waitForFormContext(submitted);
			await workbench.clickDialogControl(submitted, "West preview");
			await workbench.clickDialogControl(submitted, "Accessibility review");
			await workbench.clickDialogControl(submitted, "Submit");
			await settled("submit-form", "completed");
			await workbench.waitForFormOutcomes("resolved");

			const dismissed = await present("dismiss-form", "ask-form");
			await workbench.waitForQuestions(1, 1);
			await workbench.clickQuestionsControl("Questions (1)");
			await workbench.waitForFormContext(dismissed);
			await workbench.clickDialogControl(dismissed, "Dismiss");
			await settled("dismiss-form", "aborted");
			await workbench.waitForFormOutcomes("resolved", "cancelled");

			assert.deepEqual(fakeUiResponses(submitted, dismissed), [
				{ type: "extension_ui_response", id: submitted, data: { environment: "preview-west", checks: ["smoke", "a11y"], retention: 7, release: "pilot-preview" } },
				{ type: "extension_ui_response", id: dismissed, cancelled: true },
			]);

			const tab = await waitFor("active form chat tab", () => {
				const active = vscode.window.tabGroups.activeTabGroup.activeTab;
				return active?.input instanceof vscode.TabInputWebview && active.label === readMeta(formSession)?.title ? active : undefined;
			});
			assert.ok(await vscode.window.tabGroups.close(tab));
			await vscode.commands.executeCommand("ompPilot.openSession", formSession);
			await workbench.waitForFormOutcomes("resolved", "cancelled");
		} finally {
			workbench?.close();
			await stopAndClose(formSession, client);
			await waitFor("form session host stopped", () => readMeta(formSession)?.status === "stopped");
			fs.rmSync(fixture, { recursive: true, force: true });
		}
	});

	it("previews exclusive built-in ask forms read-only until each form activates", async () => {
		const previous = new Set(sessionIds());
		const fixture = fs.mkdtempSync(path.join(workspace, "exclusive-asks-"));
		await vscode.commands.executeCommand("ompPilot.newSession", fixture);
		const session = await waitFor("new exclusive asks session", () => sessionIds().find(id => !previous.has(id)));
		let client: HostClient | undefined;
		let workbench: Workbench | undefined;
		try {
			const meta = await waitFor("exclusive asks session ready", () => {
				const current = readMeta(session);
				return current?.status === "idle" && current.permissionState?.status === "ready" ? current : undefined;
			});
			const { client: askClient } = await HostClient.connect(meta.socket, "e2e-exclusive-asks");
			client = askClient;
			workbench = await Workbench.connect({ cwd: fixture });
			askClient.send({ t: "rpc", cmd: { type: "prompt", id: "exclusive-asks", message: "ask-queued" } });
			const first = await askClient.next("first built-in ask form request", message => message.t === "event"
				&& message.ev.type === "extension_ui_request" && message.ev.method === "form");
			assert.ok(first.t === "event" && typeof first.ev.id === "string" && typeof first.ev.html === "string");
			const firstId = first.ev.id;
			const firstPrompt = "Which region should receive the rollout?";
			const secondPrompt = "Which checks should run?";
			await workbench.waitForQuestionSummary('[data-tool-family="ask"]', ["Rollout region", firstPrompt], ["East preview", "West preview"]);
			await workbench.waitForQuestionSummary('[data-tool-family="ask"]', ["Verification plan", secondPrompt], ["Smoke test", "Full verification"]);
			await workbench.clickQuestionsControl("Questions (2)");
			await workbench.waitForQuestions(1, 2, { id: firstId, prompt: firstPrompt });
			await workbench.waitForWebview("right-aligned navigation and read-only queued ask preview", `
				const questions = doc.querySelector('.questions');
				const toggle = questions?.querySelector('.question-toggle');
				const previous = questions?.querySelector('[aria-label="Previous question"]');
				const position = questions?.querySelector('.question-position');
				const next = questions?.querySelector('[aria-label="Next question"]');
				const preview = doc.querySelector('#questions-panel .queued-ask');
				const bounds = [toggle, position, previous, next].map(el => el?.getBoundingClientRect());
				return toggle?.checkVisibility() && toggle.textContent.trim() === 'Questions (2)'
					&& previous?.checkVisibility() && next?.checkVisibility() && position?.textContent.trim() === '1 of 2'
					&& bounds.every(Boolean) && bounds[0].right <= bounds[1].left && bounds[1].right <= bounds[2].left
					&& bounds[2].right <= bounds[3].left && bounds[3].right > bounds[0].right
					&& preview?.hidden && preview.textContent.includes('Queued') && preview.textContent.includes(${JSON.stringify(secondPrompt)})
					&& !preview.querySelector('input, select, textarea, button, vscode-button, [role=button]');
			`);
			await workbench.clickQuestionsControl("Next question");
			await workbench.waitForWebview("next queued form is a read-only preview with no active RPC dialog", `
				const preview = doc.querySelector('#questions-panel .queued-ask:not([hidden])');
				const active = [...doc.querySelectorAll('#questions-panel .dialog[data-request-id]')].filter(dialog => dialog.checkVisibility());
				return preview?.checkVisibility() && preview.textContent.includes(${JSON.stringify(secondPrompt)})
					&& !preview.querySelector('input, select, textarea, button, vscode-button, [role=button]') && active.length === 0;
			`);
			assert.equal(askClient.received.filter(message => message.t === "event" && message.ev.type === "extension_ui_request" && message.ev.method === "form").length, 1,
				"navigating to a queued ask must not open its form");
			assert.deepEqual(fakeUiResponses(firstId), [], "previewing the second ask must not submit either form");
			await workbench.clickQuestionsControl("Previous question");
			await workbench.waitForQuestions(1, 2, { id: firstId, prompt: firstPrompt });
			await workbench.clickDialogControl(firstId, "West preview");
			await workbench.clickDialogControl(firstId, "Submit");
			const second = await askClient.next("second built-in ask form opens after the first submits", message => message.t === "event"
				&& message.ev.type === "extension_ui_request" && message.ev.method === "form");
			assert.ok(second.t === "event" && typeof second.ev.id === "string" && typeof second.ev.html === "string");
			const secondId = second.ev.id;
			assert.notEqual(firstId, secondId);
			await workbench.waitForQuestions(1, 1, { id: secondId, prompt: secondPrompt });
			await workbench.clickDialogControl(secondId, "Full verification");
			await workbench.clickDialogControl(secondId, "Submit");
			const result = await askClient.next("exclusive asks turn settles", message => message.t === "event"
				&& message.ev.type === "prompt_result" && typeof message.ev.id === "string" && message.ev.id.endsWith(":exclusive-asks"));
			assert.ok(result.t === "event");
			assert.equal(result.ev.status, "completed");
			assert.deepEqual(fakeUiResponses(firstId, secondId), [
				{ type: "extension_ui_response", id: firstId, data: { region: "west" } },
				{ type: "extension_ui_response", id: secondId, data: { checks: "full" } },
			]);
			await workbench.waitForWebview("each ask card shows its submitted display answer", `
				const answers = [...doc.querySelectorAll('[data-tool-call-id] [data-tool-family="ask"] .question-summary-item')];
				const answerFor = prompt => answers.find(item => item.querySelector('.question-summary-heading, .question-summary-prompt')?.textContent.trim() === prompt)
					?.querySelector('.question-summary-answer')?.textContent.trim();
				return answerFor(${JSON.stringify(firstPrompt)}) === 'West preview'
					&& answerFor(${JSON.stringify(secondPrompt)}) === 'Full verification';
			`);
			await workbench.waitForQuestions();
		} finally {
			workbench?.close();
			await stopAndClose(session, client);
			await waitFor("exclusive asks session host stopped", () => readMeta(session)?.status === "stopped");
			fs.rmSync(fixture, { recursive: true, force: true });
		}
	});

	it("navigates concurrent Questions below Todos and submits only fully accepted requests", async () => {
		await joinEditorGroups();
		const previous = new Set(sessionIds());
		const fixture = fs.mkdtempSync(path.join(workspace, "concurrent-questions-"));
		const config = vscode.workspace.getConfiguration("ompPilot");
		const originalLocation = config.inspect<string>("panelLocation")?.workspaceValue;
		await config.update("panelLocation", "active", vscode.ConfigurationTarget.Workspace);
		try {
			await vscode.commands.executeCommand("ompPilot.newSession", fixture);
		} finally {
			await config.update("panelLocation", originalLocation, vscode.ConfigurationTarget.Workspace);
		}
		const session = await waitFor("new concurrent questions session", () => sessionIds().find(id => !previous.has(id)));
		let client: HostClient | undefined;
		let workbench: Workbench | undefined;
		try {
			const meta = await waitFor("concurrent questions session ready", () => {
				const current = readMeta(session);
				return current?.status === "idle" && current.permissionState?.status === "ready" ? current : undefined;
			});
			const { client: questionClient } = await HostClient.connect(meta.socket, "e2e-questions");
			client = questionClient;
			workbench = await Workbench.connect({ cwd: fixture });
			questionClient.send({ t: "rpc", cmd: { type: "prompt", id: "pending-questions", message: "ask-concurrently" } });
			const requests = new Map<string, string>();
			for (let i = 0; i < 2; i++) {
				const request = await questionClient.next("concurrent OMP question request", m => m.t === "event"
					&& m.ev.type === "extension_ui_request" && (m.ev.method === "ask" || m.ev.method === "form"));
				assert.ok(request.t === "event" && typeof request.ev.id === "string" && typeof request.ev.method === "string");
				requests.set(request.ev.method, request.ev.id);
			}
			const form = requests.get("form");
			const ask = requests.get("ask");
			assert.ok(form && ask && form !== ask, "expected two outstanding OMP requests with distinct IDs");
			const first = { id: ask, prompt: "Pick a release window" };
			const second = { id: ask, prompt: "Pick a verification lane" };
			const resolved = (id: string) => questionClient.next(`host resolution of ${id}`, m => m.t === "ui_resolved" && m.id === id);
			const formPrompts = ["Preview rollout", "Target environment", "Release checks"];
			const formChoices = ["East preview", "West preview", "Smoke test", "Accessibility review", "Performance test"];

			await workbench.waitForQuestions(1, 3);
			await workbench.waitForQuestionsBelowTodos();
			await workbench.waitForQuestionSummary('.pilot-question[data-status="pending"]', [first.prompt, second.prompt], ["Today", "Tomorrow", "Smoke", "Full"]);
			await workbench.waitForQuestionSummary('.pilot-question[data-status="pending"]', formPrompts, formChoices);
			await workbench.waitForQuestionSummary("[data-tool-call-id]", formPrompts, formChoices);
			await workbench.clickQuestionsControl("Questions (3)");
			await workbench.waitForQuestions(1, 3, first);
			await workbench.waitForQuestionsBelowTodos();
			await workbench.clickDialogControl(ask, "Tomorrow");
			await workbench.clickDialogControl(ask, "Accept answer");
			await workbench.waitForQuestions(2, 3, second);
			assert.deepEqual(fakeUiResponses(ask, form), [], "accepting the first question must not submit either request");
			await workbench.clickDialogControl(ask, "Full");
			await workbench.collapseQuestionWithEscape(ask);
			await workbench.waitForQuestions(2, 3);
			await workbench.clickQuestionsControl("Next question");
			await workbench.waitForQuestions(3, 3);
			await workbench.clickQuestionsControl("Questions (3)");
			await workbench.waitForQuestions(3, 3, { id: form, prompt: "Preview rollout" });
			await workbench.clickDialogControl(form, "West preview");
			await workbench.clickDialogControl(form, "Submit");
			await resolved(form);
			await workbench.waitForQuestions(2, 2, second);
			const formReply = { type: "extension_ui_response", id: form, data: { environment: "preview-west", checks: ["smoke"], retention: 7, release: "pilot-preview" } };
			assert.deepEqual(fakeUiResponses(ask, form), [formReply], "settling the independent form must not submit the partial ask");
			await workbench.clickQuestionsControl("Questions (2)");
			await workbench.waitForQuestions(2, 2);
			await workbench.waitForQuestionSummary('.pilot-question[data-status="resolved"]', formPrompts, formChoices);
			await workbench.clickQuestionsControl("Questions (2)");
			await workbench.waitForQuestions(2, 2, second);
			await workbench.clickQuestionsControl("Previous question");
			await workbench.waitForQuestions(1, 2, first);
			await workbench.clickQuestionsControl("Next question");
			await workbench.waitForQuestions(2, 2, second);
			await workbench.clickDialogControl(ask, "Accept answer");
			await resolved(ask);
			const result = await questionClient.next("concurrent questions prompt result", m => m.t === "event"
				&& m.ev.type === "prompt_result" && typeof m.ev.id === "string" && m.ev.id.endsWith(":pending-questions"));
			assert.ok(result.t === "event");
			assert.equal(result.ev.status, "completed");
			assert.deepEqual(fakeUiResponses(ask, form), [formReply, {
				type: "extension_ui_response", id: ask, answers: [{ id: "q1", selectedOptions: ["Tomorrow"] }, { id: "q2", selectedOptions: ["Full"] }],
			}]);
			await workbench.waitForQuestions();
			await workbench.waitForWebview("Todos remains visible after both questions settle", `
				return doc.querySelector('.todos .todo-summary')?.checkVisibility() === true;
			`);
		} finally {
			workbench?.close();
			await stopAndClose(session, client);
			await waitFor("concurrent questions session host stopped", () => readMeta(session)?.status === "stopped");
			fs.rmSync(fixture, { recursive: true, force: true });
		}
	});

	it("identifies and cancels the Stop picker and the busy confirmation without stopping the host", async () => {
		const meta = await startOwnedSession();
		const { id, socket, pid } = meta;
		await waitForIdleWindowHost(meta);
		const { client } = await HostClient.connect(socket, "e2e-busy-stop");
		try {
			client.send({ t: "rpc", cmd: { type: "get_test_emit", id: "busy", state: { isStreaming: true, isSettled: false }, frames: [{ type: "agent_start" }] } });
			const busy = await waitFor("busy session in the window and on disk", () => {
				const meta = readMeta(id);
				return meta?.status === "working" && windowSession(id).windowStatus === "working" ? meta : undefined;
			});
			const workbench = await Workbench.forDiagnostics();
			try {
				for (const surface of ["picker", "confirmation"] as const) {
					const pending = surface === "picker" ? vscode.commands.executeCommand("ompPilot.stopSession") : vscode.commands.executeCommand("ompPilot.stopSession", id);
					activeStep = { operation: "ompPilot.stopSession", pending };
					const prompts = await Promise.race([
						pending.then(() => assert.fail(`Stop completed without the ${surface}`)),
						waitFor(`visible Stop ${surface}`, async () => {
							const visible = await workbench.sessionPrompts();
							const ready = surface === "picker" ? visible.pickers.some(picker => picker.choices.includes(`${cornerRollFirstFrame} ${busy.title}`))
								: visible.dialogs.some(dialog => dialog.buttons.includes("Stop"));
							return ready ? visible : undefined;
						}, 7_000),
					]);
					if (surface === "picker") assert.ok(prompts.pickers[0].placeholder.endsWith(stopPicker));
					else {
						assert.ok(prompts.dialogs[0].message.includes(`"${busy.title}" is working. Stop it?`));
						assert.ok(prompts.dialogs[0].buttons.includes("Cancel"));
					}
					await cancelUnexpectedStop(workbench, prompts, busy.title, pending);
					await waitFor(`Stop ${surface} dismissed`, async () => {
						const { dialogs, pickers } = await workbench.sessionPrompts();
						return !dialogs.length && !pickers.length;
					}, 7_000);
					activeStep = undefined;
					assert.equal(readMeta(id)?.status, "working");
					assert.deepEqual(hostPids(id), [pid]);
				}
			} finally {
				workbench.close();
			}
		} finally {
			client.close();
		}
	});

	it("creates, stops, and resumes a session that survives desktop exit and reattaches", async function () {
		this.timeout(75_000);
		const current: SessionStep = activeStep = { operation: "join editor groups" };
		const step = (operation: string) => {
			// A timed-out body must not resume a host or hand it to the launcher after cleanup began.
			if (activeStep !== current) throw new Error(`Session fixture expired before ${operation}`);
			current.operation = operation;
		};
		const execute = async (name: string, ...args: string[]) => {
			step(name);
			current.pending = vscode.commands.executeCommand(name, ...args);
			await waitForCommand(name, current.pending, name === "ompPilot.stopSession" ? 5_000 : 20_000);
			current.pending = undefined;
		};
		await joinEditorGroups();
		step("ompPilot.newSession");
		const initialSession = await startOwnedSession();
		const { id, pid, ompPid, socket, cwd, title } = initialSession;
		step("initial host and chat attachment");
		assert.equal(cwd, workspace);
		// sun_path holds ~104 bytes: a deep state dir (macOS's /var/folders/… temp) uses a short tmp path.
		const preferred = path.join(sessionDir(id), "s.sock");
		assert.equal(socket, Buffer.byteLength(preferred) < 100 ? preferred : path.join(privateSocketDir(), `${id}.sock`));
		assert.ok(fs.existsSync(socket), "socket missing");
		assert.ok(pidAlive(pid), `host ${pid} not alive`);
		assert.ok(ompPid && pidAlive(ompPid), `omp ${ompPid} not alive`);
		assertDetached(pid);
		assert.equal(procStat(ompPid)?.ppid, pid, "omp is not a child of the session host");
		assert.deepEqual(fakeArgv(ompPid).slice(0, 4), ["--mode", "rpc-ui", "--cwd", workspace]);
		await waitFor("new session's chat panel tab", () => vscode.window.tabGroups.all.some(group => group.tabs.some(tab =>
			tab.label === title && tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith("ompPilot.chat"))), 10_000);
		await waitFor("new chat panel attached before stop", () => (readMeta(id)?.viewers ?? 0) > 0);
		step("window connection to the original host");
		await waitForIdleWindowHost(initialSession);

		const helloFile = path.join(workspace, "hello.txt");
		const previousHello = fs.existsSync(helloFile) ? fs.readFileSync(helloFile) : undefined;
		const previousExisting = fs.readFileSync(existingFile);
		step("connect seed client");
		const { client } = await HostClient.connect(socket, "e2e-survival-seed");
		try {
			step("seed first file change");
			await promptFileChange(client, writeHello, helloFile);
			step("seed second file change");
			await promptFileChange(client, "edit existing.txt original => changed", existingFile);
		} finally {
			client.close();
			if (previousHello) fs.writeFileSync(helloFile, previousHello);
			else fs.rmSync(helloFile, { force: true });
			fs.writeFileSync(existingFile, previousExisting);
		}
		step("both file changes persisted and both turns settled in the window");
		const { ompSessionFile: transcript } = await waitFor(current.operation, () => {
			const meta = readMeta(id);
			return meta?.pid === pid && seededSessionReady(meta, windowSession(id)) ? meta : undefined;
		});
		assert.ok(transcript, "meta has no ompSessionFile to resume");
		const recordedChanges = readChanges(id);
		assert.deepEqual(recordedChanges.flatMap(change => change.files.map(file => [file.path, file.op])), [[helloFile, "create"], [existingFile, "update"]]);

		await execute("ompPilot.stopSession", id);
		step("stopped metadata");
		const stopped = await waitFor("meta stopped", () => {
			const meta = readMeta(id);
			return meta?.status === "stopped" ? meta : undefined;
		});
		assert.equal(stopped.exitReason, "stopped");
		step("original host, OMP and socket removal");
		await waitFor("host exited", () => !pidAlive(pid), 15_000);
		await waitFor("omp exited", () => !pidAlive(ompPid), 15_000);
		await waitFor("socket removed", () => !fs.existsSync(stopped.socket), 5_000);

		assert.ok(stopped.ompSessionId);
		const childDir = transcript.slice(0, -".jsonl".length);
		fs.mkdirSync(childDir, { recursive: true });
		const recordedChild = "RecoveredWorker";
		const recordedOutput = "Saved output from a finished OMP child";
		const timestamp = new Date().toISOString();
		fs.writeFileSync(path.join(childDir, `${recordedChild}.jsonl`), [
			JSON.stringify({ type: "session", version: 3, id: "recorded-child", timestamp, cwd: workspace, parentSession: transcript }),
			JSON.stringify({ type: "message", id: "child-message", parentId: null, timestamp, message: { role: "assistant", timestamp: Date.now(), content: [{ type: "text", text: recordedOutput }] } }),
			"",
		].join("\n"));

		await resumeStoppedSession(id, execute);
		step("resumed host and panel attachment");
		const resumed = await waitFor("resumed session idle", () => {
			const meta = readMeta(id);
			return meta?.status === "idle" && meta.permissionState?.status === "ready" ? meta : undefined;
		});
		assert.equal(resumed.id, id);
		assert.equal(resumed.createdAt, stopped.createdAt);
		assert.notEqual(resumed.pid, pid, "same host pid after resume");
		assert.ok(resumed.ompPid && pidAlive(resumed.pid) && pidAlive(resumed.ompPid));
		assertDetached(resumed.pid);
		const argv = fakeArgv(resumed.ompPid);
		assert.equal(argv[argv.indexOf("--resume") + 1], transcript, `resume did not pass the transcript: ${argv.join(" ")}`);
		await waitFor("open chat panel reattached to the resumed host", () => (readMeta(id)?.viewers ?? 0) > 0, 10_000);
		await execute("ompPilot.openSession", id);
		step("restored chat and recorded child output");
		const workbench = await Workbench.connect(resumed.title);
		try {
			await workbench.waitForRestoredAssistant("Wrote hello.txt");
			await workbench.waitForRestoredAssistant(recordedOutput, recordedChild);
		} finally {
			workbench.close();
		}

		step("resumed host snapshot");
		const { client: observer, snapshot } = await HostClient.connect(resumed.socket, "e2e-desktop");
		observer.close();
		assert.ok(JSON.stringify(snapshot.messages).includes(writeHello), "resumed transcript lost earlier prompts");
		assert.equal(fs.existsSync(path.join(sessionDir(id), "output-journal.jsonl")), false, "the host wrote a duplicate output history");
		assert.deepEqual(snapshot.changes, recordedChanges, "resumed host did not reload changes.jsonl");
		const beforeResume = sessionIds().filter(session => readMeta(session)?.status !== "stopped").sort();
		await execute("ompPilot.resumeSession", id);
		step("verify running host and transfer to launcher");
		assert.equal(readMeta(id)?.pid, resumed.pid, "resuming a running session replaced its host");
		assert.deepEqual(sessionIds().filter(session => readMeta(session)?.status !== "stopped").sort(), beforeResume, "resuming a running session launched another session");

		// The launcher owns this host after the desktop exits, including for a focused run of this journey.
		fs.writeFileSync(stateFile, JSON.stringify({ id, pid: resumed.pid, ompPid: resumed.ompPid, socket: resumed.socket, protocolVersion: HOST_PROTOCOL_VERSION }));
		survivorId = id;
	});

	after(async () => {
		// Leave only the designated session for the launcher's post-exit check.
		const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab =>
			tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith("ompPilot.chat"));
		if (tabs.length) await vscode.window.tabGroups.close(tabs);
		for (const session of sessionIds()) {
			if (session !== survivorId && !preexistingSessions.has(session) && readMeta(session)?.status === "stopped") {
				fs.rmSync(sessionDir(session), { recursive: true, force: true });
			}
		}
		await vscode.commands.executeCommand("ompPilot.refresh");
	});
});
