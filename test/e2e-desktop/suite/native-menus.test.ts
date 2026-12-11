// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { gitOk } from "../../../src/ext/worktree-git";
import { launchHost, readHostVersion, readLauncherSettings, sendToHost, sessionPermissionMode, terminalHandoffActive, terminalLockPath, writeLauncherSettings } from "../../../src/shared/launch";
import { permissionModeInArgs } from "../../../src/shared/permissions";
import { OrganizeStore, readOrgFile } from "../../../src/shared/organize";
import { lockOwner } from "../../../src/shared/process-lock";
import { type SessionMeta, sessionDir } from "../../../src/shared/protocol";
import { readScheduler, writeScheduler } from "../../../src/shared/scheduler";
import { SYSTEMD_UNIT, ServerClient, serviceUnitPaths, stopServer } from "../../../src/shared/server-client";
import { readLaunchArgs, writeLaunchArgs } from "../../../src/shared/session-config";
import { DevTools } from "./history-probe";
import { HostClient, env, hostPids, joinEditorGroups, pidAlive, readMeta, readQueue, sessionIds, waitFor } from "./util";
import { Workbench } from "./workbench";

const workspace = env("OMP_E2E_WORKSPACE");
const subject = "Menu fixture Amber";
const comparison = "Menu fixture Cobalt";
const viewActions = ".pane-header .actions .action-label";
const sessionOverflow = '.pane-header [aria-label="Sessions actions"] .codicon-toolbar-more';
const treeRows = (view: string) => `.customview-tree [role="tree"][aria-label=${JSON.stringify(view)}] [role="treeitem"]`;
const treeLabels = (view: string) => `${treeRows(view)} .monaco-icon-name-container`;
const sessionLabels = treeLabels("Sessions");
const taskLabels = treeLabels("Tasks");

function createStoppedSession(title: string, cwd: string, now: number): string {
	const id = randomUUID();
	const dir = sessionDir(id);
	const meta: SessionMeta = {
		id, title, cwd, status: "stopped", pid: 0, socket: path.join(dir, "s.sock"), createdAt: now, updatedAt: now, changedFiles: 0,
	};
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(meta));
	return id;
}

function subjectTabs(): vscode.Tab[] {
	return vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab => tab.label === subject && tab.input instanceof vscode.TabInputWebview);
}

describe("OMP Pilot — Native menus", () => {
	const settings = [
		["workbench.view.alwaysShowHeaderActions", true],
		["ompPilot.groupBy", "none"],
		["ompPilot.sortBy", "activity"],
		["ompPilot.sessionScope", "workspace"],
		["ompPilot.panelLocation", "active"],
	] as const;
	const originalSettings = new Map<string, unknown>();
	const global = vscode.ConfigurationTarget.Global;
	let workbench: Workbench;
	let fixture: string;
	let sessions: string[];
	let fixtureGroupNames: string[];
	let outside: string | undefined;

	async function addSession(title: string, cwd = workspace, timestamp = Date.now()): Promise<string> {
		const id = createStoppedSession(title, cwd, timestamp);
		sessions.push(id);
		await vscode.commands.executeCommand("ompPilot.refresh");
		return id;
	}

	async function showSessions(): Promise<void> {
		await vscode.commands.executeCommand("ompPilot.sessions.focus");
		await workbench.waitForNativeControl(sessionLabels, subject);
		await workbench.waitForNativeListSettled('.customview-tree [role="tree"][aria-label="Sessions"]');
	}

	async function sessionMenu(label: string, row = subject): Promise<void> {
		await workbench.waitForNativeListSettled('.customview-tree [role="tree"][aria-label="Sessions"]');
		await workbench.useNativeControl(sessionLabels, row, "right");
		await workbench.chooseNativeMenu(label);
	}

	async function sessionInline(label: string, row = subject): Promise<void> {
		await workbench.waitForNativeListSettled('.customview-tree [role="tree"][aria-label="Sessions"]');
		await workbench.waitForNativeControl(sessionLabels, row);
		await workbench.useNativeControl(sessionLabels, row, "hover");
		await workbench.useNativeControl(`${treeRows("Sessions")}:hover .action-label`, label);
	}

	async function explorerFolderMenu(label: string): Promise<void> {
		await vscode.commands.executeCommand("revealInExplorer", vscode.Uri.file(fixture));
		await workbench.useNativeControl('.explorer-folders-view [role="treeitem"] .label-name', path.basename(fixture), "right");
		await workbench.chooseNativeMenu(label);
	}

	function clickPaletteCommand(label: string): Promise<void> {
		return workbench.choosePilotCommand(label, "palette");
	}

	function chooseCenterCommand(label: string): Promise<void> {
		return workbench.choosePilotCommand(label, "center-shortcut");
	}

	async function chooseCenterCommandFromSessions(label: string): Promise<void> {
		await workbench.waitForNativeListSettled('.pane-header:has([aria-label="Sessions actions"])');
		await workbench.waitForNativeListSettled('.customview-tree [role="tree"][aria-label="Sessions"]');
		await workbench.useNativeControl(sessionOverflow);
		await workbench.chooseNativeMenu("Command Center");
		await workbench.pickCommandCenterCommand(label);
	}

	before(async () => {
		const configuration = vscode.workspace.getConfiguration();
		for (const [key, value] of settings) {
			originalSettings.set(key, configuration.inspect(key)?.globalValue);
			await configuration.update(key, value, global);
		}
	});

	after(async () => {
		for (const [key, value] of originalSettings) await vscode.workspace.getConfiguration().update(key, value, global);
	});

	beforeEach(async () => {
		sessions = [];
		fixtureGroupNames = [];
		outside = undefined;
		const temp = fs.mkdtempSync(path.join(workspace, "native-menu-"));
		fixture = temp;
		workbench = await Workbench.connect(subject);
	});

	afterEach(async () => {
		try {
			await workbench.dismissNativeOverlay();
			const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab =>
				tab.input instanceof vscode.TabInputText && path.dirname(tab.input.uri.fsPath) === fixture,
			);
			await vscode.window.tabGroups.close([...subjectTabs(), ...tabs]);
		} finally {
			workbench?.close();
			if (fixtureGroupNames.length) {
				const store = new OrganizeStore();
				for (const { id, name } of store.data.groups) {
					if (fixtureGroupNames.includes(name)) store.deleteGroup(id);
				}
			}
			for (const id of sessions) {
				const meta = readMeta(id);
				if (meta && meta.status !== "stopped") await sendToHost(meta, { t: "stop" });
				if (hostPids(id).length) await waitFor(`native menu fixture host ${id} exited`, () => hostPids(id).length === 0, 15_000);
				fs.rmSync(sessionDir(id), { recursive: true, force: true });
			}
			if (fixture) fs.rmSync(fixture, { recursive: true, force: true });
			if (outside) fs.rmSync(outside, { recursive: true, force: true });
			await vscode.commands.executeCommand("ompPilot.organize.clearFilter");
			const configuration = vscode.workspace.getConfiguration("ompPilot");
			for (const [key, value] of [["groupBy", "none"], ["sortBy", "activity"]] as const) {
				if (configuration.get(key) !== value) await configuration.update(key, value, global);
			}
			await vscode.commands.executeCommand("ompPilot.refresh");
		}
	});

	it("opens Sessions and Tasks from the OMP Pilot Activity Bar item", async () => {
		await addSession(subject);
		await vscode.commands.executeCommand("workbench.view.explorer");
		await workbench.waitForNativeControl(sessionLabels, subject, false);
		await workbench.useNativeControl('.activitybar .action-label[aria-label^="OMP Pilot"], .activitybar .action-item[aria-label^="OMP Pilot"]');
		await workbench.waitForNativeControl(sessionLabels, subject);
		await workbench.waitForNativeControl(taskLabels, subject);
	});

	it("renames a session and adds a task from relocated views", async () => {
		const id = await addSession(subject);
		const renamed = `${subject} relocated`;
		const task = "Review the relocated task";
		try {
			await vscode.commands.executeCommand("workbench.action.moveFocusedView", "ompPilot.sessions");
			await workbench.pickByPlaceholder("Select a Destination for the View", "New Panel Entry");
			await workbench.waitForNativeControl(`.part.panel ${sessionLabels}`, subject);
			await workbench.waitForNativeListSettled('.part.panel .customview-tree [role="tree"][aria-label="Sessions"]');
			await workbench.useNativeControl(`.part.panel ${sessionLabels}`, subject, "right");
			await workbench.chooseNativeMenu("Rename Session…");
			await workbench.quickInput("Session title", { text: renamed });
			await waitFor("rename from the Panel persists to the selected session", () => readMeta(id)?.title === renamed);

			await vscode.commands.executeCommand("workbench.action.moveFocusedView", "ompPilot.tasks");
			await workbench.pickByPlaceholder("Select a Destination for the View", "New Secondary Side Bar Entry");
			await workbench.waitForNativeControl(`.part.auxiliarybar ${taskLabels}`, renamed);
			await workbench.waitForNativeListSettled('.part.auxiliarybar .customview-tree [role="tree"][aria-label="Tasks"]');
			await workbench.useNativeControl(`.part.auxiliarybar ${taskLabels}`, renamed, "hover");
			await workbench.useNativeControl(`.part.auxiliarybar ${treeRows("Tasks")}:hover .action-label`, "Add Task…");
			await workbench.quickInput("New task", { text: task });
			await waitFor("task from the Secondary Side Bar is queued on the renamed session", () =>
				readQueue(id)?.tasks.some(entry => entry.title === task && entry.status === "pending"));
		} finally {
			await vscode.commands.executeCommand("workbench.action.resetViewLocations");
			await vscode.commands.executeCommand("workbench.action.closePanel");
			await vscode.commands.executeCommand("ompPilot.sessions.focus");
		}
	});

	it("switches session scope through Command Center, the Sessions toolbar, and the Command Palette", async () => {
		await addSession(subject);
		outside = fs.mkdtempSync(path.join(path.dirname(workspace), "native-menu-outside-"));
		await addSession(comparison, outside);
		await showSessions();
		await workbench.waitForNativeControl(sessionLabels, "Other folders", false);

		await chooseCenterCommandFromSessions("Show All Sessions");
		await workbench.useNativeControl(sessionLabels, "Other folders");
		await workbench.waitForNativeControl(sessionLabels, comparison);

		await workbench.useNativeControl(viewActions, "Show This Workspace's Sessions");
		await workbench.waitForNativeControl(sessionLabels, "Other folders", false);
		await workbench.waitForNativeControl(sessionLabels, subject);

		await workbench.useNativeControl(viewActions, "Show All Sessions");
		await workbench.expandNativeTreeRow(sessionLabels, "Other folders");
		await workbench.waitForNativeControl(sessionLabels, comparison);
		await workbench.useNativeControl(viewActions, "Show This Workspace's Sessions");
		await workbench.waitForNativeControl(sessionLabels, comparison, false);
		await workbench.waitForNativeControl(sessionLabels, "Other folders", false);

		await workbench.choosePilotCommand("Show All Sessions", "center-shortcut");
		await workbench.waitForNativeControl(sessionLabels, "Other folders");
		await chooseCenterCommand("Show This Workspace's Sessions");
		await workbench.waitForNativeControl(sessionLabels, "Other folders", false);

		await clickPaletteCommand("Show All Sessions");
		await workbench.waitForNativeControl(sessionLabels, "Other folders");
		await clickPaletteCommand("Show This Workspace's Sessions");
		await workbench.waitForNativeControl(sessionLabels, "Other folders", false);
		await workbench.waitForNativeControl(sessionLabels, subject);
	});

	it("previews a Sessions filter, restores it on Escape, and clears an accepted filter from the toolbar", async () => {
		await addSession(subject);
		await addSession(comparison);
		await showSessions();
		await workbench.waitForNativeControl(sessionLabels, comparison);

		await workbench.useNativeControl(viewActions, "Filter Sessions…");
		await workbench.quickInput("Filter Sessions", { text: "amber", accept: false });
		await workbench.waitForNativeControl(sessionLabels, comparison, false);
		await workbench.waitForNativeControl(sessionLabels, subject);
		await workbench.quickInput("Filter Sessions", { key: "Escape" });
		await workbench.waitForNativeControl(sessionLabels, comparison);

		await workbench.useNativeControl(viewActions, "Filter Sessions…");
		await workbench.quickInput("Filter Sessions", { text: "cobalt" });
		await workbench.waitForNativeControl(sessionLabels, subject, false);
		await workbench.waitForNativeControl(sessionLabels, comparison);
		await workbench.useNativeControl(viewActions, "Clear Sessions Filter");
		await workbench.waitForNativeControl(sessionLabels, subject);
	});

	for (const [placement, activate] of [["Command Palette", clickPaletteCommand], ["Command Center", chooseCenterCommand]] as const) {
		it(`filters, groups, and sorts the Sessions list from the ${placement}`, async () => {
			await addSession(subject, workspace, Date.now() - 3_000);
			await addSession(comparison);
			await showSessions();
			await workbench.waitForNativeOrder(sessionLabels, [comparison, subject]);
			await activate("Filter Sessions…");
			await workbench.quickInput("Filter Sessions", { text: "cobalt" });
			await workbench.waitForNativeControl(sessionLabels, subject, false);
			await workbench.waitForNativeControl(sessionLabels, comparison);
			await activate("Clear Sessions Filter");
			await workbench.waitForNativeControl(sessionLabels, subject);
			await activate("Group Sessions By…");
			await workbench.pickByPlaceholder("Group the Sessions view by", "Status");
			await workbench.waitForNativeControl(sessionLabels, "Stopped");
			await workbench.expandNativeTreeRow(sessionLabels, "Stopped");
			await workbench.waitForNativeOrder(sessionLabels, [comparison, subject]);
			await activate("Sort Sessions By…");
			await workbench.pickByPlaceholder("Sort sessions within each group by", "Name");
			await workbench.waitForNativeOrder(sessionLabels, [subject, comparison]);
		});
	}

	function writeTranscript(transcript: string, token: string, cwd: string): string {
		const ompSessionId = randomUUID();
		const timestamp = new Date().toISOString();
		fs.writeFileSync(transcript, [
			JSON.stringify({ type: "session", version: 3, id: ompSessionId, cwd, timestamp }),
			JSON.stringify({ type: "session_info", name: subject, timestamp }),
			JSON.stringify({ type: "message", id: "20000001", parentId: null, timestamp, message: {
				role: "assistant", content: [{ type: "text", text: token }], timestamp: Date.now(),
			} }),
			"",
		].join("\n"));
		return ompSessionId;
	}

	async function addTranscript(token: string, cwd = workspace): Promise<{ id: string; transcript: string }> {
		const id = await addSession(subject, cwd);
		const transcript = path.join(fixture, "history.jsonl");
		const ompSessionId = writeTranscript(transcript, token, cwd);
		const meta = readMeta(id);
		assert.ok(meta);
		fs.writeFileSync(path.join(sessionDir(id), "meta.json"), JSON.stringify({ ...meta, ompSessionFile: transcript, ompSessionId, updatedAt: meta.updatedAt + 1 }));
		await vscode.commands.executeCommand("ompPilot.refresh");
		return { id, transcript };
	}

	function addRemovalSnapshot(id: string): string {
		const snapshot = path.join(sessionDir(id), "blobs", "removal-snapshot");
		fs.mkdirSync(path.dirname(snapshot));
		fs.writeFileSync(snapshot, ["Pilot snapshot fixture", ""].join("\n"));
		return snapshot;
	}

	it("canceling Remove Session keeps Pilot snapshots and the external transcript", async () => {
		const { id, transcript } = await addTranscript("Transcript retained on cancel");
		const snapshot = addRemovalSnapshot(id);
		const saved = fs.readFileSync(transcript);

		await showSessions();
		await sessionMenu("Remove Session");
		await workbench.confirm("Cancel", subject);
		await workbench.waitForNativeControl(".monaco-dialog-box .monaco-button", "Remove", false);

		assert.equal(readMeta(id)?.id, id);
		assert.equal(fs.readFileSync(snapshot, "utf8"), ["Pilot snapshot fixture", ""].join("\n"));
		assert.deepEqual(fs.readFileSync(transcript), saved);
	});

	it("Remove Session refuses an unselected nested transcript before deleting Pilot state", async () => {
		const { id, transcript } = await addTranscript("External transcript selected by the record");
		const snapshot = addRemovalSnapshot(id);
		const nested = path.join(sessionDir(id), "previous-history", "nested.jsonl");
		fs.mkdirSync(path.dirname(nested));
		const saved = fs.readFileSync(transcript);
		writeTranscript(nested, "Different session with no Pilot record", workspace);
		const savedNested = fs.readFileSync(nested);

		await showSessions();
		await sessionMenu("Remove Session");
		await workbench.confirm("Remove", subject);
		await workbench.waitForNotification(nested, "contains");

		assert.equal(readMeta(id)?.ompSessionFile, transcript);
		assert.equal(fs.readFileSync(snapshot, "utf8"), ["Pilot snapshot fixture", ""].join("\n"));
		assert.deepEqual(fs.readFileSync(nested), savedNested);
		assert.deepEqual(fs.readFileSync(transcript), saved);
	});

	it("Remove Session deletes Pilot snapshots and keeps the external transcript", async () => {
		const { id, transcript } = await addTranscript("Transcript retained after removal");
		addRemovalSnapshot(id);
		const saved = fs.readFileSync(transcript);

		await showSessions();
		await sessionMenu("Remove Session");
		await workbench.confirm("Remove", subject);
		await waitFor("Pilot session directory and snapshots removed", () => !fs.existsSync(sessionDir(id)));

		assert.deepEqual(fs.readFileSync(transcript), saved);
	});

	it("Remove Selected Stopped Sessions protects a selected record with a nested transcript", async () => {
		const id = await addSession(subject);
		await addSession(comparison, workspace, Date.now() - 3_000);
		const nested = path.join(sessionDir(id), "bulk-nested.jsonl");
		writeTranscript(nested, "Unrecorded transcript in a selected Pilot directory", workspace);
		const saved = fs.readFileSync(nested);
		const configuration = vscode.workspace.getConfiguration("workbench.list");
		const initialOpenMode = configuration.inspect<string>("openMode")?.globalValue;
		try {
			await configuration.update("openMode", "doubleClick", global);
			await showSessions();
			await workbench.waitForNativeOrder(sessionLabels, [subject, comparison]);
			await workbench.useNativeControl(sessionLabels, subject);
			await workbench.useNativeControl(sessionLabels, comparison, "left", 8); // CDP Shift selects the range.
			await sessionMenu("Remove Selected Stopped Sessions…");
			await workbench.confirm("Remove", "2 stopped sessions");
			await workbench.waitForNotification(nested, "contains");

			assert.equal(readMeta(id)?.id, id);
			assert.deepEqual(fs.readFileSync(nested), saved);
		} finally {
			await configuration.update("openMode", initialOpenMode, global);
		}
	});

	async function checkHistorySearch(open: () => Promise<void>): Promise<void> {
		const token = `transcript-only-${randomUUID()}`;
		const { id } = await addTranscript(token);
		await open();
		await workbench.useNativeControl('.quick-input-widget input[placeholder^="Search omp transcripts"]');
		const renderer = await DevTools.connect();
		try {
			await renderer.request("Input.insertText", { text: token });
		} finally {
			renderer.close();
		}
		await workbench.quickInput("1 matching session", { key: "Enter", focusedItem: subject });
		await workbench.confirm("View Transcript", subject);
		await workbench.waitForRestoredAssistant(token);
		assert.equal(readMeta(id)?.status, "stopped");
	}

	it("searches transcript contents from the Sessions overflow and opens a stopped result read-only", () => checkHistorySearch(async () => {
		await showSessions();
		await workbench.useNativeControl(sessionOverflow);
		await workbench.chooseNativeMenu("Search Session History…");
	}));

	it("searches transcript contents through the Command Palette and opens a stopped result read-only", () =>
		checkHistorySearch(() => clickPaletteCommand("Search Session History…")));

	it("searches transcript contents from the Command Center and opens a stopped result read-only", () =>
		checkHistorySearch(() => workbench.choosePilotCommand("Search Session History…", "center-shortcut")));

	async function checkShare(mode: string, flags: readonly string[], open: () => Promise<void>): Promise<void> {
		const { id, transcript } = await addTranscript("Shareable fixture text");
		const terminals = new Set(vscode.window.terminals);
		const log = env("FAKE_OMP_LOG");
		const start = fs.existsSync(log) ? fs.statSync(log).size : 0;
		const shareRuns = () => fs.existsSync(log) ? fs.readFileSync(log).subarray(start).toString("utf8").split("\n")
			.filter(Boolean).map(line => JSON.parse(line) as { argv?: string[] }).filter(row => row.argv?.[0] === "share") : [];
		async function chooseShare(): Promise<void> {
			await open();
			await workbench.pickByPlaceholder(`Share "${subject}": uploads its transcript`, mode);
		}
		const dialogButtons = ".monaco-dialog-box .monaco-button";
		const title = `Publish "${subject}" outside this machine?`;
		const details = [title, "secret GitHub Gist", "If Gist creation fails", "configured share server without asking again"];
		function assertNotPublished(): void {
			assert.deepEqual(shareRuns(), []);
			assert.ok(vscode.window.terminals.every(terminal => terminals.has(terminal)));
		}
		try {
			await chooseShare();
			await workbench.waitForNativeControl(dialogButtons, "Publish with OMP");
			assertNotPublished();
			await workbench.confirm("Cancel", ...details);
			await workbench.waitForNativeControl(dialogButtons, "Publish with OMP", false);
			assertNotPublished();
			await chooseShare();
			await workbench.waitForNativeControl(dialogButtons, "Publish with OMP");
			assertNotPublished();
			await workbench.confirm("Publish with OMP", ...details);
			await waitFor("local fake OMP receives the confirmed share request", () => shareRuns().length > 0);
			assert.deepEqual(shareRuns().map(row => row.argv), [["share", transcript, ...flags]]);
			assert.equal(readMeta(id)?.status, "stopped");
		} finally {
			for (const terminal of vscode.window.terminals) if (!terminals.has(terminal) && terminal.name === "omp share") terminal.dispose();
			await vscode.commands.executeCommand("workbench.action.closePanel");
		}
	}

	for (const [placement, open] of [
		["Sessions row", async () => {
			await showSessions();
			await sessionMenu("Share Session…");
		}],
		...([["Command Palette", clickPaletteCommand], ["Command Center", chooseCenterCommand]] as const).map(([placement, activate]) => [placement, async () => {
			await activate("Share Session…");
			await workbench.pickByPlaceholder("Share which session?", subject);
		}] as const),
	] as const) {
		for (const [mode, flags] of [["Encrypted Share Link", []], ["Secret GitHub Gist", ["--gist"]]] as const) {
			it(`requires confirmation for ${mode} via the ${placement} before dispatch to the fixture CLI`, () => checkShare(mode, flags, open));
		}
	}

	async function checkTerminalHandoff(open: () => Promise<void>, existing?: { id: string; transcript: string }): Promise<void> {
		const { id, transcript } = existing ?? await addTranscript("Terminal handoff fixture text");
		if (!existing) writeLaunchArgs(id, ["--approval-mode", "always-ask"]);
		const log = env("FAKE_OMP_LOG");
		const start = fs.existsSync(log) ? fs.statSync(log).size : 0;
		let terminal: vscode.Terminal | undefined;
		try {
			await open();
			terminal = await waitFor("new transcript terminal", () => vscode.window.terminals.find(tab => tab.name.includes(subject)), 5_000).catch(async (error: unknown) => {
				throw new Error(`${String(error)}; workbench: ${JSON.stringify(await workbench.nativeContext())}; terminals: ${vscode.window.terminals.map(terminal => terminal.name).join(", ")}`, { cause: error });
			});
			const terminalPid = await terminal.processId;
			assert.ok(terminalPid);
			await waitFor("terminal OMP started with the selected transcript", () => {
				if (!fs.existsSync(log)) return false;
				return fs.readFileSync(log).subarray(start).toString("utf8").split("\n").filter(Boolean).some(line => {
					const row = JSON.parse(line) as { pid: number; argv?: string[] };
					const args = row.argv;
					return row.pid === terminalPid && args?.includes(transcript) && !args.includes("--mode") && args[args.indexOf("--approval-mode") + 1] === "always-ask";
				});
			});
			assert.equal(readMeta(id)?.status, "stopped", "the background host must not run while the terminal owns the transcript");
			terminal.dispose();
			terminal = undefined;
			const resumed = await waitFor("background host is ready after terminal exit", () => {
				const meta = readMeta(id);
				return meta?.status === "idle" && meta.permissionState?.status === "ready" ? meta : undefined;
			});
			assert.equal(resumed.ompSessionFile, transcript);
		} finally {
			terminal?.dispose();
			if (readMeta(id)?.status !== "stopped") {
				await vscode.commands.executeCommand("ompPilot.stopSession", id);
				await waitFor("resumed handoff fixture stopped", () => readMeta(id)?.status === "stopped");
			}
		}
	}

	it("hands a stopped transcript to omp's Terminal UI from the Sessions row and resumes it on exit", () => checkTerminalHandoff(async () => {
		await showSessions();
		await sessionMenu("Continue Session in omp's Terminal UI");
	}));

	it("refuses terminal handoff for a stopped transcript with inherited Plan", async () => {
		const { id, transcript } = await addTranscript("Inherited Plan handoff fixture", fixture);
		const extension = vscode.extensions.getExtension("allworldit.omp-pilot");
		const omp = vscode.workspace.getConfiguration("ompPilot").get<string>("path");
		assert.ok(extension && omp);
		const hostScript = path.join(extension.extensionPath, "out", "host.js");
		const launcher = readLauncherSettings();
		let active: SessionMeta;
		try {
			writeLauncherSettings({ ...launcher, mode: "plan" });
			launchHost({ hostScript, omp, hostVersion: readHostVersion(hostScript), extraArgs: [] }, { id, cwd: fixture, resumeFile: transcript });
			assert.equal(permissionModeInArgs(readLaunchArgs(id) ?? []), undefined);
			active = await waitFor("background host acknowledges its permission policy", () => {
				const meta = readMeta(id);
				return meta?.status === "idle" && meta.permissionState?.status === "ready" ? meta : undefined;
			});
			assert.equal(active.permissionMode, "plan");
		} finally {
			writeLauncherSettings({ mode: launcher.mode });
		}
		await vscode.commands.executeCommand("ompPilot.refresh");
		await vscode.commands.executeCommand("ompPilot.stopSession", id);
		const stopped = await waitFor("the host exits and keeps its acknowledged policy", () => {
			const meta = readMeta(id);
			return meta?.status === "stopped" && !pidAlive(active.pid) ? meta : undefined;
		});
		assert.equal(stopped.permissionMode, "plan");
		assert.equal(permissionModeInArgs(readLaunchArgs(id) ?? []), undefined);
		await vscode.commands.executeCommand("ompPilot.refresh");
		const previous = [...vscode.window.terminals];
		await vscode.commands.executeCommand("ompPilot.continueInTerminal", id);
		await workbench.waitForNotification("unavailable in Plan mode", "contains");
		assert.deepEqual([...vscode.window.terminals], previous);
		assert.equal(terminalHandoffActive(id), false);

		// A later explicit stopped-mode selection in Session Settings supersedes the old acknowledgement.
		await showSessions();
		await sessionMenu("Session Settings…");
		const settings = "Pick a setting to change, then Apply (Esc discards)";
		await workbench.pickByPlaceholder(settings, "Permission mode");
		await workbench.pickByPlaceholder("Native OMP approval policy (Plan adds a read-only tool gate)", "Ask");
		await workbench.pickByPlaceholder(settings, "Apply");
		await waitFor("new stopped mode saved", () => permissionModeInArgs(readLaunchArgs(id) ?? []) === "ask");
		await checkTerminalHandoff(async () => { await vscode.commands.executeCommand("ompPilot.continueInTerminal", id); }, { id, transcript });
	});

	it("preserves a waiting question on terminal handoff cancellation and interrupts it on confirmation", async () => {
		const { id, transcript } = await addTranscript("Saved before the waiting handoff");
		writeLaunchArgs(id, ["--approval-mode", "always-ask"]);
		await vscode.commands.executeCommand("ompPilot.resumeSession", id);
		const live = await waitFor("live handoff fixture with acknowledged Ask policy", () => {
			const meta = readMeta(id);
			return meta?.status === "idle" && meta.permissionMode === "ask" && meta.permissionState?.status === "ready" ? meta : undefined;
		});
		await vscode.commands.executeCommand("ompPilot.openInEditor", id);
		await workbench.waitForRootActivity("ready");
		const previous = [...vscode.window.terminals];
		const title = `Move "${subject}" to omp's terminal UI?`;
		const matchingTerminal = () => vscode.window.terminals.find(terminal => !previous.includes(terminal) && terminal.name.includes(subject));
		async function ask(): Promise<string> {
			await workbench.sendComposerMessage("ask");
			await waitFor("the fixture asks a live question", () => readMeta(id)?.status === "waiting");
			const { client, snapshot } = await HostClient.connect(live.socket, "e2e-terminal-handoff");
			try {
				const pending = snapshot.pendingUi.find(request => request.method === "ask");
				assert.ok(pending);
				return pending.id;
			} finally {
				client.close();
			}
		}
		try {
			const original = await ask();
			const cancelled = vscode.commands.executeCommand("ompPilot.continueInTerminal", id);
			await workbench.confirm("Cancel", title);
			await cancelled;
			assert.equal(matchingTerminal(), undefined);
			assert.equal(terminalHandoffActive(id), false);
			assert.equal(readMeta(id)?.pid, live.pid);
			const { client, snapshot } = await HostClient.connect(live.socket, "e2e-terminal-handoff-after-cancel");
			try {
				assert.ok(snapshot.pendingUi.some(request => request.id === original && request.method === "ask"));
				client.send({ t: "ui_response", res: { id: original, answers: [{ id: "q1", selectedOptions: ["beta"] }] } });
				await workbench.waitForRestoredAssistant("chose beta");
			} finally {
				client.close();
			}
			await workbench.waitForRootActivity("ready");
			const interrupted = await ask();
			assert.notEqual(interrupted, original);
			const confirmed = vscode.commands.executeCommand("ompPilot.continueInTerminal", id);
			await workbench.confirm("Continue in Terminal", title, "saved history", "unanswered", "interrupt", "cannot answer it in the terminal");
			await confirmed;
			const terminal = await waitFor("terminal opened after confirmation", matchingTerminal);
			assert.equal(pidAlive(live.pid), false);
			assert.equal(pidAlive(live.ompPid), false);
			const terminalPid = await terminal.processId;
			assert.ok(terminalPid);
			await waitFor("the terminal holds the handoff reservation", () => lockOwner(terminalLockPath(id))?.pid === terminalPid);
			terminal.dispose();
			const resumed = await waitFor("Pilot resumed the saved transcript after the terminal exited", () => {
				const meta = readMeta(id);
				return meta?.status === "idle" && meta.permissionState?.status === "ready" ? meta : undefined;
			});
			assert.equal(resumed.ompSessionFile, transcript);
			assert.equal(terminalHandoffActive(id), false);
			const replacement = await HostClient.connect(resumed.socket, "e2e-terminal-handoff-resumed");
			try {
				assert.deepEqual(replacement.snapshot.pendingUi, []);
			} finally {
				replacement.client.close();
			}
		} finally {
			matchingTerminal()?.dispose();
		}
	});

	for (const [placement, activate] of [["Command Palette", clickPaletteCommand], ["Command Center", chooseCenterCommand]] as const) {
		it(`hands a stopped transcript to omp's Terminal UI via ${placement} and resumes it on exit`, () => checkTerminalHandoff(async () => {
			await activate("Continue Session in omp's Terminal UI");
			await workbench.pickByPlaceholder("Continue which session in omp's terminal UI?", subject);
		}));
	}

	it("runs Doctor and opens a local diagnostics report from the Sessions overflow", async () => {
		await addSession(subject);
		const chooseFromOverflow = async (label: string) => {
			await showSessions();
			await workbench.waitForNativeListSettled('.pane-header:has([aria-label="Sessions actions"])');
			await workbench.activateNativeControlWithKeyboard(sessionOverflow);
			await workbench.chooseNativeMenuWithKeyboard(label);
		};
		await chooseFromOverflow("Run Doctor");
		const doctor = await waitFor("active Doctor tab", () => {
			const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
			return tab?.input instanceof vscode.TabInputWebview && tab.label === "OMP Pilot Doctor" ? tab : undefined;
		});
		try {
			await workbench.waitForWebview("Doctor reports the configured fixture executable", `
				return doc.querySelector('h1')?.textContent === 'OMP Pilot Doctor' && doc.body.innerText.includes('omp 19.0.0');
			`);
			await checkLocalIssueReport(() => chooseFromOverflow("Report Issue…"));
		} finally {
			await vscode.window.tabGroups.close(doctor);
		}
	});

	async function checkLocalIssueReport(openReport: () => Promise<void>): Promise<void> {
		// All three entry points use the same notice. Require a fresh one for this invocation.
		await vscode.commands.executeCommand("notifications.clearAll");
		await openReport();
		const report = await waitFor("local Markdown diagnostics", () => {
			const document = vscode.window.activeTextEditor?.document;
			return document?.isUntitled && document.getText().startsWith("# OMP Pilot Doctor") ? document : undefined;
		});
		try {
			assert.equal(report.languageId, "markdown");
			assert.match(report.getText(), /omp 19\.0\.0/);
			assert.ok(!report.getText().includes(env("HOME")));
			// VS Code retains notifications in the center even when it suppresses a burst of toasts.
			await vscode.commands.executeCommand("notifications.showList");
			await workbench.waitForNativeControl(".notifications-center .notification-list-item-message",
				"Local OMP Pilot diagnostics are open. Review them before saving or sharing; no report has been submitted.");
		} finally {
			await vscode.commands.executeCommand("notifications.hideList");
			await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
		}
	}

	for (const [placement, activate] of [["Command Palette", clickPaletteCommand], ["Command Center", chooseCenterCommand]] as const) {
		it(`opens a redacted local issue report via ${placement}`, async () => {
			await checkLocalIssueReport(() => activate("Report Issue…"));
		});

		it(`copies redacted local diagnostics via ${placement}`, async () => {
			const clipboard = await vscode.env.clipboard.readText();
			try {
				await vscode.env.clipboard.writeText("");
				await activate("Copy Diagnostics");
				const copied = await waitFor("redacted diagnostics copied to clipboard", async () => {
					const value = await vscode.env.clipboard.readText();
					return value.startsWith("# OMP Pilot Doctor") ? value : undefined;
				});
				assert.match(copied, /omp 19\.0\.0/);
				assert.ok(!copied.includes(env("HOME")));
			} finally {
				await vscode.env.clipboard.writeText(clipboard);
			}
		});
	}

	async function checkDoctorRepair(activate: (label: string) => Promise<void>): Promise<void> {
		const { id: stale, transcript } = await addTranscript("Doctor keeps the saved fixture transcript.");
		const metaFile = path.join(sessionDir(stale), "meta.json");
		const raw = readMeta(stale);
		assert.ok(raw);
		fs.writeFileSync(metaFile, JSON.stringify({ ...raw, status: "working", pid: 0 }));
		const originalTranscript = fs.readFileSync(transcript, "utf8");
		await activate("Run Doctor");
		const doctor = await waitFor("active Doctor tab", () => {
			const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
			return tab?.input instanceof vscode.TabInputWebview && tab.label === "OMP Pilot Doctor" ? tab : undefined;
		});
		try {
			await workbench.activateWebviewLink(`a.button[href^="command:ompPilot.doctor.markStopped?"][href*="${stale}"]`, "Mark stopped");
			await waitFor("Doctor persisted the repaired state", () => (JSON.parse(fs.readFileSync(metaFile, "utf8")) as SessionMeta).status === "stopped");
			assert.equal(fs.readFileSync(transcript, "utf8"), originalTranscript);
		} finally {
			await vscode.window.tabGroups.close(doctor);
		}
	}

	it("repairs a stale session from Doctor without changing its transcript via the Command Palette", () => checkDoctorRepair(clickPaletteCommand));
	it("repairs a stale session from Doctor without changing its transcript via the Command Center", () => checkDoctorRepair(chooseCenterCommand));

	it("groups Sessions by status and sorts sessions within the group from the overflow menu", async () => {
		await addSession(subject, workspace, Date.now() - 3_000);
		await addSession(comparison);
		await showSessions();
		await workbench.waitForNativeOrder(sessionLabels, [comparison, subject]);

		await workbench.useNativeControl(sessionOverflow);
		await workbench.chooseNativeMenu("Group Sessions By…");
		await workbench.pickByPlaceholder("Group the Sessions view by", "Status");
		await workbench.waitForNativeControl(sessionLabels, "Stopped");
		await workbench.expandNativeTreeRow(sessionLabels, "Stopped");
		await workbench.waitForNativeOrder(sessionLabels, [comparison, subject]);

		await workbench.useNativeControl(sessionOverflow);
		await workbench.chooseNativeMenu("Sort Sessions By…");
		await workbench.pickByPlaceholder("Sort sessions within each group by", "Name");
		await workbench.waitForNativeOrder(sessionLabels, [subject, comparison]);

		await workbench.useNativeControl(sessionOverflow);
		await workbench.chooseNativeMenu("Group Sessions By…");
		await workbench.pickByPlaceholder("Group the Sessions view by", "None");
		await workbench.waitForNativeControl(sessionLabels, "Stopped", false);

		await workbench.useNativeControl(sessionOverflow);
		await workbench.chooseNativeMenu("Sort Sessions By…");
		await workbench.pickByPlaceholder("Sort sessions within each group by", "Last Activity");
		await workbench.waitForNativeOrder(sessionLabels, [comparison, subject]);
	});

	it("applies color and tags to the selected row and finds it by tag", async () => {
		const id = await addSession(subject);
		const other = await addSession(comparison);
		await showSessions();
		await sessionMenu("Set Color…");
		await workbench.pickByPlaceholder("Color label of the session", "🔴 Red");
		await waitFor("selected session color", () => readOrgFile().sessions[id]?.color === "red");

		await sessionMenu("Edit Tags…");
		await workbench.quickInput(`Tags of “${subject}” (space separated; empty removes all)`, { text: "#audit #release" });
		await waitFor("selected session tags", () => readOrgFile().sessions[id]?.tags?.includes("release"));
		assert.deepEqual(readOrgFile().sessions[id]?.tags, ["audit", "release"]);
		assert.equal(readOrgFile().sessions[other]?.color, undefined);
		assert.equal(readOrgFile().sessions[other]?.tags, undefined);

		await workbench.useNativeControl(viewActions, "Filter Sessions…");
		await workbench.quickInput("Filter Sessions", { text: "#release" });
		await workbench.waitForNativeControl(sessionLabels, comparison, false);
		await workbench.waitForNativeControl(sessionLabels, subject);
		await workbench.useNativeControl(viewActions, "Clear Sessions Filter");
		await workbench.waitForNativeControl(sessionLabels, comparison);
	});

	it("moves a row from activity sorting into persistent manual order", async () => {
		const amberId = await addSession(subject, workspace, Date.now() - 3_000);
		const cobaltId = await addSession(comparison);
		const third = "Menu fixture Indigo";
		const indigoId = await addSession(third, workspace, Date.now() - 6_000);
		await showSessions();
		await workbench.waitForNativeOrder(sessionLabels, [comparison, subject, third]);
		await sessionMenu("Move Up");
		await workbench.waitForNativeOrder(sessionLabels, [subject, comparison]);
		assert.equal(vscode.workspace.getConfiguration("ompPilot").get("sortBy"), "manual");
		await vscode.commands.executeCommand("ompPilot.refresh");
		await workbench.waitForNativeListSettled('.customview-tree [role="tree"][aria-label="Sessions"]');
		await workbench.waitForNativeOrder(sessionLabels, [subject, comparison]);
		await sessionMenu("Move Down");
		await workbench.waitForNativeOrder(sessionLabels, [comparison, subject, third]);
		await sessionMenu("Move to Top", third);
		await workbench.waitForNativeOrder(sessionLabels, [third, comparison, subject]);
		const order = readOrgFile().sessions;
		assert.ok(order[indigoId].rank! < order[cobaltId].rank! && order[cobaltId].rank! < order[amberId].rank!);
		await workbench.useNativeControl(viewActions, "Refresh");
		await workbench.waitForNativeListSettled('.customview-tree [role="tree"][aria-label="Sessions"]');
		await workbench.waitForNativeOrder(sessionLabels, [third, comparison, subject]);
	});

	it("persists a session priority and reorders the priority-sorted tree", async () => {
		await vscode.workspace.getConfiguration("ompPilot").update("sortBy", "priority", global);
		const id = await addSession(subject, workspace, Date.now() - 3_000);
		const other = await addSession(comparison);
		await showSessions();
		await workbench.waitForNativeOrder(sessionLabels, [comparison, subject]);

		await sessionMenu("Set Priority…");
		await workbench.pickByPlaceholder(`Priority of “${subject}” (also decides which waiting session runs next)`, "Urgent");
		await workbench.waitForNativeOrder(sessionLabels, [subject, comparison]);
		const entries = readOrgFile().sessions;
		assert.equal(entries[id]?.priority, "urgent");
		assert.equal(entries[other]?.priority, undefined);
	});

	for (const [placement, activate] of [["Command Palette", clickPaletteCommand], ["Command Center", chooseCenterCommand]] as const) {
		it(`organizes only the selected session through the ${placement}`, async () => {
			await vscode.workspace.getConfiguration("ompPilot").update("sortBy", "priority", global);
			const id = await addSession(subject, workspace, Date.now() - 3_000);
			const other = await addSession(comparison);
			await showSessions();
			await workbench.waitForNativeOrder(sessionLabels, [comparison, subject]);
			async function selectSession(label: string, picker: string): Promise<void> {
				await activate(label);
				await workbench.pickByPlaceholder(picker, subject);
			}

			await selectSession("Set Color…", "Color which session?");
			await workbench.pickByPlaceholder("Color label of the session", "🔴 Red");
			await waitFor("selected session is red", () => readOrgFile().sessions[id]?.color === "red");
			await selectSession("Edit Tags…", "Tag which session?");
			await workbench.quickInput(`Tags of “${subject}” (space separated; empty removes all)`, { text: "#audit" });
			await waitFor("selected session is tagged", () => readOrgFile().sessions[id]?.tags?.includes("audit"));
			await selectSession("Set Priority…", "Set the priority of which session?");
			await workbench.pickByPlaceholder(`Priority of “${subject}” (also decides which waiting session runs next)`, "Urgent");
			await workbench.waitForNativeOrder(sessionLabels, [subject, comparison]);
			assert.equal(readOrgFile().sessions[id]?.priority, "urgent");

			await selectSession("Pin", "Pin which session?");
			await workbench.waitForNativeControl(sessionLabels, "Pinned");
			assert.equal(readOrgFile().sessions[id]?.pinned, true);
			await selectSession("Unpin", "Unpin which session?");
			await workbench.waitForNativeControl(sessionLabels, "Pinned", false);
			assert.notEqual(readOrgFile().sessions[id]?.pinned, true);
			await selectSession("Archive", "Archive which session?");
			await workbench.waitForNativeControl(sessionLabels, subject, false);
			await workbench.waitForNativeControl(sessionLabels, comparison);
			assert.equal(readOrgFile().sessions[id]?.archived, true);
			assert.equal(readMeta(id)?.title, subject);
			await selectSession("Unarchive", "Unarchive which session?");
			await workbench.waitForNativeOrder(sessionLabels, [subject, comparison]);
			assert.notEqual(readOrgFile().sessions[id]?.archived, true);
			assert.equal(readOrgFile().sessions[other], undefined);
		});
	}

	it("resumes, stops and removes only the Sessions rows selected together", async () => {
		const untouched = await addSession("Unselected fixture", workspace, Date.now() - 5_000);
		const other = await addSession(comparison, workspace, Date.now() - 3_000);
		const id = await addSession(subject);
		const configuration = vscode.workspace.getConfiguration("workbench.list");
		const initialOpenMode = configuration.inspect<string>("openMode")?.globalValue;
		async function selectBoth(): Promise<void> {
			await workbench.waitForNativeListSettled('.customview-tree [role="tree"][aria-label="Sessions"]');
			await workbench.useNativeControl(sessionLabels, subject);
			await workbench.useNativeControl(sessionLabels, comparison, "left", 8); // CDP Shift selects the range.
		}
		try {
			await configuration.update("openMode", "doubleClick", global);
			await showSessions();
			await workbench.waitForNativeOrder(sessionLabels, [subject, comparison, "Unselected fixture"]);
			await selectBoth();
			await sessionMenu("Resume Selected Sessions");
			await waitFor("both selected sessions have ready hosts", () => [id, other].every(selected => {
				const meta = readMeta(selected);
				return meta?.status === "idle" && meta.permissionState?.status === "ready" && meta.ompSessionFile;
			}));
			assert.equal(readMeta(untouched)?.status, "stopped");
			assert.equal(subjectTabs().length, 0, "bulk resume should leave the sessions in the background");

			await selectBoth();
			await sessionMenu("Stop Selected Sessions");
			await workbench.confirm("Stop", "2 sessions");
			await waitFor("both selected sessions stopped", () => [id, other].every(selected => readMeta(selected)?.status === "stopped"));
			await selectBoth();
			await sessionMenu("Remove Selected Stopped Sessions…");
			await workbench.confirm("Remove", "2 stopped sessions");
			await waitFor("both selected session records removed", () => !readMeta(id) && !readMeta(other));
			await workbench.waitForNativeControl(sessionLabels, subject, false);
			await workbench.waitForNativeControl(sessionLabels, comparison, false);
			await workbench.waitForNativeControl(sessionLabels, "Unselected fixture");
			assert.equal(readMeta(untouched)?.status, "stopped");
		} finally {
			for (const selected of [id, other]) {
				const meta = readMeta(selected);
				if (!meta || meta.status === "stopped") continue;
				await vscode.commands.executeCommand("ompPilot.stopSession", selected);
				await waitFor("bulk lifecycle fixture stopped", () => readMeta(selected)?.status === "stopped");
			}
			await configuration.update("openMode", initialOpenMode, global);
		}
	});

	for (const [placement, open] of [
		["Sessions row", async (label: string) => sessionMenu(label)],
		["Command Palette", clickPaletteCommand],
		["Command Center", chooseCenterCommand],
	] as const) {
		async function openForSubject(label: string, picker: string): Promise<void> {
			await showSessions();
			await open(label);
			if (placement !== "Sessions row") await workbench.pickByPlaceholder(picker, subject);
		}

		it(`saves Session Settings for the selected stopped session from the ${placement}`, async () => {
			const other = await addSession(comparison);
			const id = await addSession(subject);
			const otherArgs = readLaunchArgs(other);
			await openForSubject("Session Settings…", "Skills, tools & model of which session?");
			const settingsPicker = "Pick a setting to change, then Apply (Esc discards)";
			await workbench.pickByPlaceholder(settingsPicker, "Rules");
			await workbench.waitForNativeControl(".quick-input-widget .quick-input-list .monaco-list-row .label-description", "off");
			await workbench.pickByPlaceholder(settingsPicker, "Apply");
			await waitFor("saved no-rules option for the selected session", () => readLaunchArgs(id)?.includes("--no-rules"), 4_000);
			assert.equal(readMeta(id)?.status, "stopped");
			assert.deepEqual(readLaunchArgs(other), otherArgs);
		});

		it(`renames only the selected stopped session from the ${placement}`, async () => {
			const other = await addSession(comparison);
			const id = await addSession(subject);
			const renamed = "Renamed native fixture";
			await openForSubject("Rename Session…", "Rename which session?");
			await workbench.quickInput("Session title", { text: renamed });
			await waitFor("selected session title saved", () => readMeta(id)?.title === renamed);
			await workbench.waitForNativeControl(sessionLabels, renamed);
			await workbench.waitForNativeControl(sessionLabels, subject, false);
			assert.equal(readMeta(id)?.status, "stopped");
			assert.equal(readMeta(other)?.title, comparison);
		});

		it(`sets the saved permission mode of the selected stopped session from the ${placement}`, async () => {
			const other = await addSession(comparison);
			const id = await addSession(subject);
			const otherArgs = readLaunchArgs(other);
			await openForSubject("Set Permission Mode…", "Set the permission mode of which session?");
			await workbench.pickByPlaceholder("Native OMP approval policy (Plan adds a read-only tool gate)", "Plan");
			await waitFor("selected session remains stopped and is configured to resume in Plan mode", () => {
				const meta = readMeta(id);
				return meta?.status === "stopped" && sessionPermissionMode(meta) === "plan";
			});
			assert.deepEqual(readLaunchArgs(other), otherArgs);
		});
	}

	it("reorders custom groups through their Sessions row menus without moving member sessions", async () => {
		await vscode.workspace.getConfiguration("ompPilot").update("groupBy", "group", global);
		const id = await addSession(subject);
		const names = ["Order group Amber", "Order group Cobalt", "Order group Indigo"];
		const [amber, cobalt, indigo] = names;
		await showSessions();
		try {
			await sessionMenu("New Group…");
			await workbench.quickInput("New group name", { text: amber });
			const group = await waitFor("the first group owns the session", () => {
				const state = readOrgFile();
				return state.groups.find(entry => entry.name === amber && state.sessions[id]?.groupId === entry.id);
			});
			for (const name of [cobalt, indigo]) {
				await workbench.waitForNativeListSettled('.pane-header:has([aria-label="Sessions actions"])');
				await workbench.useNativeControl(sessionOverflow);
				await workbench.chooseNativeMenu("New Group…");
				await workbench.quickInput("New group name", { text: name });
				await workbench.waitForNativeControl(sessionLabels, name);
			}
			await workbench.expandNativeTreeRow(sessionLabels, amber);
			await sessionMenu("Move to Group…");
			await workbench.pickByPlaceholder("Move 1 session to…", amber);
			await waitFor("the session is in Amber before reordering", () => readOrgFile().sessions[id]?.groupId === group.id);
			await workbench.waitForNativeOrder(sessionLabels, names);
			for (const [command, row, order] of [
				["Move Up", cobalt, [cobalt, amber, indigo]],
				["Move Down", cobalt, names],
				["Move to Top", indigo, [indigo, amber, cobalt]],
			] satisfies [string, string, string[]][]) {
				await sessionMenu(command, row);
				await workbench.waitForNativeOrder(sessionLabels, order);
				await waitFor(`persisted group order after ${command}`, () => {
					const state = readOrgFile();
					const saved = state.groups.filter(entry => names.includes(entry.name)).sort((a, b) => a.order - b.order);
					return saved.length === order.length && saved.every((entry, index) => entry.name === order[index]);
				});
				assert.equal(readOrgFile().sessions[id]?.groupId, group.id);
			}
		} finally {
			for (const name of names) {
				const state = readOrgFile();
				const group = state.groups.find(entry => entry.name === name);
				if (!group) continue;
				await workbench.dismissNativeOverlay();
				await sessionMenu("Delete Group…", name);
				if (state.sessions[id]?.groupId === group.id) await workbench.confirm("Delete Group", name);
				await workbench.waitForNativeControl(sessionLabels, name, false);
			}
		}
	});

	it("creates, edits, and deletes a custom group without deleting its session", async () => {
		await vscode.workspace.getConfiguration("ompPilot").update("groupBy", "group", global);
		const id = await addSession(subject);
		const groupName = "Native menu custom group";
		await showSessions();
		await sessionMenu("New Group…");
		await workbench.quickInput("New group name", { text: groupName });
		const group = await waitFor("custom group with the selected session", () => {
			const state = readOrgFile();
			return state.groups.find(group => group.name === groupName && group.id === state.sessions[id]?.groupId);
		});
		await workbench.waitForNativeOrder(sessionLabels, [groupName, subject]);

		await sessionMenu("Remove from Group");
		await waitFor("session detached from the group", () => !readOrgFile().sessions[id]?.groupId);
		await sessionMenu("Move to Group…");
		await workbench.pickByPlaceholder("Move 1 session to…", groupName);
		await waitFor("selected session moved back into the group", () => readOrgFile().sessions[id]?.groupId === group.id);

		const renamed = "Renamed native group";
		await sessionMenu("Rename Group…", groupName);
		await workbench.quickInput("Group name", { text: renamed });
		await workbench.waitForNativeOrder(sessionLabels, [renamed, subject]);
		await sessionMenu("Change Group Icon…", renamed);
		await workbench.pickByPlaceholder(`Icon of “${renamed}”`, "rocket");
		await waitFor("group name and icon persisted", () => readOrgFile().groups.some(entry => entry.id === group.id && entry.name === renamed && entry.icon === "rocket"));
		const subgroup = "Native nested group";
		await sessionMenu("New Sub-group…", renamed);
		await workbench.quickInput(`New group inside “${renamed}”`, { text: subgroup });
		const child = await waitFor("nested group saved under the selected parent", () =>
			readOrgFile().groups.find(entry => entry.name === subgroup && entry.parentId === group.id));
		await workbench.waitForNativeControl(sessionLabels, subgroup);
		const previous = new Set(sessionIds());
		const previousTabs = new Set(vscode.window.tabGroups.all.flatMap(view => view.tabs));
		await sessionMenu("New Session in Group…", subgroup);
		const newId = await waitFor("group action created a managed session", () => sessionIds().find(candidate => !previous.has(candidate)));
		sessions.push(newId);
		try {
			const launched = await waitFor("new grouped session is ready", () => {
				const meta = readMeta(newId);
				return meta?.status === "idle" && meta.permissionState?.status === "ready" && meta.ompSessionFile ? meta : undefined;
			});
			assert.equal(launched.cwd, workspace);
			await waitFor("new session assigned to the selected subgroup", () => readOrgFile().sessions[newId]?.groupId === child.id);
			await workbench.waitForNativeChild(sessionLabels, subgroup, launched.title);
			await waitFor("new grouped chat is open", () => vscode.window.tabGroups.all.some(view => view.tabs.some(tab =>
				!previousTabs.has(tab) && tab.input instanceof vscode.TabInputWebview && tab.label === launched.title)));
			await sessionMenu("Delete Group…", subgroup);
			await workbench.confirm("Delete Group", subgroup);
			await waitFor("deleting the subgroup moves its running session to the parent", () => readOrgFile().sessions[newId]?.groupId === group.id);
			assert.equal(readMeta(newId)?.pid, launched.pid);
		} finally {
			await vscode.commands.executeCommand("ompPilot.stopSession", newId);
			await waitFor("grouped fixture host stopped", () => readMeta(newId)?.status === "stopped");
			const tabs = vscode.window.tabGroups.all.flatMap(view => view.tabs).filter(tab => !previousTabs.has(tab) && tab.input instanceof vscode.TabInputWebview);
			if (tabs.length) await vscode.window.tabGroups.close(tabs);
		}

		await sessionMenu("Delete Group…", renamed);
		await workbench.confirm("Delete Group", renamed);
		await workbench.waitForNativeControl(sessionLabels, renamed, false);
		await workbench.waitForNativeControl(sessionLabels, subject);
		const state = readOrgFile();
		assert.ok(!state.groups.some(entry => entry.id === group.id));
		assert.equal(state.sessions[id]?.groupId, undefined);
		assert.equal(readMeta(id)?.title, subject);
	});

	async function checkNewGroup(create: () => Promise<void>, launch: (name: string) => Promise<void>): Promise<void> {
		await vscode.workspace.getConfiguration("ompPilot").update("groupBy", "group", global);
		const unrelated = await addSession(subject);
		await showSessions();
		const name = "Native launch group";
		fixtureGroupNames.push(name);
		await create();
		await workbench.quickInput("New group name", { text: name });
		const group = await waitFor("new root group saved", () => readOrgFile().groups.find(entry => entry.name === name));
		assert.equal(group.parentId, undefined);
		assert.ok(!Object.values(readOrgFile().sessions).some(entry => entry.groupId === group.id));
		const previous = new Set(sessionIds());
		const tabs = new Set(vscode.window.tabGroups.all.flatMap(view => view.tabs));
		let started: string | undefined;
		try {
			await launch(name);
			const id = started = await waitFor("group launch creates a session", () => sessionIds().find(candidate => !previous.has(candidate)));
			sessions.push(id);
			const launched = await waitFor("group launch starts a ready host and opens its chat", () => {
				const meta = readMeta(id);
				const active = vscode.window.tabGroups.activeTabGroup.activeTab;
				return meta?.status === "idle" && active && !tabs.has(active) && active.input instanceof vscode.TabInputWebview && active.label === meta.title ? meta : undefined;
			});
			assert.equal(launched.cwd, workspace);
			await waitFor("new session assigned to the selected group", () => readOrgFile().sessions[id]?.groupId === group.id);
			assert.equal(readOrgFile().sessions[unrelated]?.groupId, undefined);
		} finally {
			const id = started;
			if (id) {
				await vscode.commands.executeCommand("ompPilot.stopSession", id);
				await waitFor("group fixture host stopped", () => hostPids(id).length === 0);
			}
			await vscode.window.tabGroups.close(vscode.window.tabGroups.all.flatMap(view => view.tabs).filter(tab => !tabs.has(tab) && tab.input instanceof vscode.TabInputWebview));
		}
	}

	it("creates an empty group from the Sessions toolbar and launches into it from its inline action", () => checkNewGroup(async () => {
		await workbench.waitForNativeListSettled('.pane-header:has([aria-label="Sessions actions"])');
		await workbench.waitForNativeListSettled('.customview-tree [role="tree"][aria-label="Sessions"]');
		await workbench.useNativeControl(sessionOverflow);
		await workbench.chooseNativeMenu("New Group…");
	}, name => sessionInline("New Session in Group…", name)));

	for (const [placement, activate] of [["Command Palette", clickPaletteCommand], ["Command Center", chooseCenterCommand]] as const) {
		it(`creates an empty group and launches into it from the ${placement}`, () => checkNewGroup(() => activate("New Group…"), async name => {
			await activate("New Session in Group…");
			await workbench.pickByPlaceholder("New session in which group?", name);
		}));

		it(`edits group membership and deletes the selected group through the ${placement}`, async () => {
			await vscode.workspace.getConfiguration("ompPilot").update("groupBy", "group", global);
			const id = await addSession(subject);
			await showSessions();
			const name = `Group fixture ${placement}`;
			const renamed = `${name} renamed`;
			const childName = `${name} child`;
			fixtureGroupNames.push(name, renamed, childName);
			await activate("New Group…");
			await workbench.quickInput("New group name", { text: name });
			const group = await waitFor("root group saved", () => readOrgFile().groups.find(entry => entry.name === name));
			async function select(label: string, picker: string, value: string): Promise<void> {
				await activate(label);
				await workbench.pickByPlaceholder(picker, value);
			}
			async function moveSession(): Promise<void> {
				await select("Move to Group…", "Move which session to a group?", subject);
				await workbench.pickByPlaceholder("Move 1 session to…", name);
				await waitFor("selected session moved into the group", () => readOrgFile().sessions[id]?.groupId === group.id);
			}
			await moveSession();
			await select("Remove from Group", "Remove which session from its group?", subject);
			await waitFor("selected session detached", () => !readOrgFile().sessions[id]?.groupId);
			await moveSession();

			await select("Rename Group…", "Rename which group?", name);
			await workbench.quickInput("Group name", { text: renamed });
			await workbench.waitForNativeControl(sessionLabels, renamed);
			await select("Change Group Icon…", "Change the icon of which group?", renamed);
			await workbench.pickByPlaceholder(`Icon of “${renamed}”`, "rocket");
			await waitFor("selected group name and icon saved", () => readOrgFile().groups.some(entry => entry.id === group.id && entry.name === renamed && entry.icon === "rocket"));
			await select("New Sub-group…", "New sub-group inside which group?", renamed);
			await workbench.quickInput(`New group inside “${renamed}”`, { text: childName });
			const child = await waitFor("new subgroup belongs to the selected parent", () => readOrgFile().groups.find(entry => entry.name === childName && entry.parentId === group.id));

			await workbench.waitForNativeChild(sessionLabels, renamed, childName);
			const tree = vscode.workspace.getConfiguration("workbench.tree");
			const initialExpandMode = tree.inspect<string>("expandMode")?.globalValue;
			try {
				// Select without collapsing the group and refreshing its tree item.
				await tree.update("expandMode", "doubleClick", global);
				await workbench.waitForNativeListSettled('.customview-tree [role="tree"][aria-label="Sessions"]');
				await workbench.useNativeControl(sessionLabels, renamed);
				await workbench.waitForNativeControl(`${treeRows("Sessions")}[aria-selected="true"] .monaco-icon-name-container`, renamed);
				await activate("Delete Group…");
				await workbench.confirm("Cancel", renamed);
				assert.ok(readOrgFile().groups.some(entry => entry.id === group.id));
			} finally {
				await tree.update("expandMode", initialExpandMode, global);
			}

			// Exercise the separate chooser path without a visible Sessions selection.
			await vscode.commands.executeCommand("workbench.view.explorer");
			await workbench.waitForNativeControl(sessionLabels, renamed, false);
			await select("Delete Group…", "Delete which group?", renamed);
			await workbench.confirm("Delete Group", renamed);
			await waitFor("parent removed, subgroup promoted, and session detached", () => {
				const { groups, sessions } = readOrgFile();
				return !groups.some(entry => entry.id === group.id) && groups.some(entry => entry.id === child.id && !entry.parentId) && !sessions[id]?.groupId;
			});
			assert.equal(readMeta(id)?.title, subject);
			await select("Delete Group…", "Delete which group?", childName);
			await waitFor("promoted group removed", () => !readOrgFile().groups.some(entry => entry.id === child.id));
		});
	}

	it("pins and unpins the selected session from its context menu", async () => {
		const id = await addSession(subject);
		await showSessions();
		await workbench.waitForNativeControl(sessionLabels, "Pinned", false);

		await sessionMenu("Pin");
		await waitFor("selected session pinned in organization state", () => readOrgFile().sessions[id]?.pinned === true, 4_000).catch(async (error: unknown) => {
			throw new Error(`${String(error)}; workbench: ${JSON.stringify(await workbench.nativeContext())}`, { cause: error });
		});
		await workbench.waitForNativeControl(sessionLabels, "Pinned");
		await workbench.waitForNativeControl(sessionLabels, subject);
		await sessionMenu("Unpin");
		await waitFor("selected session unpinned in organization state", () => !readOrgFile().sessions[id]?.pinned);
		await workbench.waitForNativeControl(sessionLabels, "Pinned", false);
		await workbench.waitForNativeControl(sessionLabels, subject);
	});

	for (const [placement, activateArchive, activateFinished] of [
		["Sessions title controls", async (label: string) => {
			await workbench.useNativeControl(sessionOverflow);
			await workbench.chooseNativeMenu(label);
		}, (label: string) => workbench.useNativeControl(viewActions, label)],
		["Command Palette", clickPaletteCommand, clickPaletteCommand],
		["Command Center", chooseCenterCommand, chooseCenterCommand],
	] as const) {
		it(`shows and hides an archived session through ${placement} without unarchiving it`, async () => {
			const id = await addSession(subject);
			await showSessions();
			await sessionMenu("Archive");
			await waitFor("selected session archived in organization state", () => readOrgFile().sessions[id]?.archived === true);
			await workbench.waitForNativeControl(sessionLabels, subject, false);
			try {
				await activateArchive("Show Archived Sessions");
				await workbench.expandNativeTreeRow(sessionLabels, "Archived");
				await workbench.waitForNativeControl(sessionLabels, subject);
				await activateArchive("Hide Archived Sessions");
				await workbench.waitForNativeControl(sessionLabels, "Archived", false);
				await workbench.waitForNativeControl(sessionLabels, subject, false);
				assert.equal(readOrgFile().sessions[id]?.archived, true);
				assert.equal(readMeta(id)?.title, subject, "hiding an archived session must not delete it");

				await activateArchive("Show Archived Sessions");
				await workbench.expandNativeTreeRow(sessionLabels, "Archived");
				await sessionMenu("Unarchive");
				await waitFor("selected session unarchived in organization state", () => !readOrgFile().sessions[id]?.archived);
				await workbench.waitForNativeControl(sessionLabels, "Archived", false);
				await workbench.waitForNativeControl(sessionLabels, subject);
			} finally {
				await vscode.commands.executeCommand("ompPilot.organize.hideArchived");
			}
		});

		it(`hides and restores finished sessions through ${placement}`, async () => {
			const id = await addSession(subject);
			await showSessions();
			try {
				await activateFinished("Hide Finished Sessions");
				await workbench.waitForNativeControl(sessionLabels, subject, false);
				assert.equal(readMeta(id)?.status, "stopped");
				await activateFinished("Show Finished Sessions");
				await workbench.waitForNativeControl(sessionLabels, subject);
			} finally {
				await vscode.commands.executeCommand("ompPilot.organize.showFinished");
			}
		});
	}

	it("opens the selected session in the sidebar or editor and removes its record", async () => {
		const id = await addSession(subject);
		await showSessions();
		await sessionMenu("Open in Side Bar");
		await workbench.waitForDraft("").catch(async (error: unknown) => {
			throw new Error(`${String(error)}; workbench: ${JSON.stringify(await workbench.nativeContext())}`, { cause: error });
		});
		assert.equal(subjectTabs().length, 0, "opening in the sidebar should not create an editor tab");

		await showSessions();
		await sessionMenu("Open in Editor Tab");
		await waitFor("selected chat in an editor tab", () => subjectTabs().some(tab => tab.isActive));
		assert.equal(subjectTabs().length, 1);

		await showSessions();
		await sessionMenu("Remove Session");
		await workbench.confirm("Remove", subject);
		await waitFor("session record removed and editor chat closed", () => !readMeta(id) && subjectTabs().length === 0);
		await workbench.waitForNativeControl(sessionLabels, subject, false);
	});

	for (const [placement, activate] of [["Command Palette", clickPaletteCommand], ["Command Center", chooseCenterCommand]] as const) {
		it(`opens the selected transcript in the sidebar and editor through the ${placement}`, async () => {
			const token = `Opened transcript from ${placement}`;
			const { id } = await addTranscript(token);
			const other = await addSession(comparison);
			await activate("Open in Side Bar");
			await workbench.pickByPlaceholder("Open which session in the side bar?", subject);
			await workbench.waitForRestoredAssistant(token);
			assert.equal(subjectTabs().length, 0);
			await activate("Open in Editor Tab");
			await workbench.pickByPlaceholder("Open which session in an editor tab?", subject);
			await waitFor("selected transcript's editor chat is active", () => subjectTabs().some(tab => tab.isActive));
			await workbench.waitForRestoredAssistant(token);
			await showSessions();
			await activate("Open Session…");
			await workbench.pickByPlaceholder("Open omp session", comparison);
			const tabs = () => vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab => tab.input instanceof vscode.TabInputWebview && tab.label === comparison);
			try {
				await waitFor("Open Session reveals the other selected chat", () => tabs().some(tab => tab.isActive));
				assert.equal(readMeta(id)?.status, "stopped");
				assert.equal(readMeta(other)?.status, "stopped");
			} finally {
				await vscode.window.tabGroups.close(tabs());
				await showSessions();
				await sessionMenu("Remove Session");
				await workbench.confirm("Remove", subject);
				await waitFor("sidebar fixture removed and its editor chat closed", () => !readMeta(id) && subjectTabs().length === 0);
			}
		});
	}

	async function checkLifecycle(activate: (label: string, picker: string) => Promise<void>, labels: readonly [string, string, string] = ["Resume Session", "Stop Session", "Remove Session"]): Promise<void> {
		const token = "Selected lifecycle retains this answer";
		const { id, transcript } = await addTranscript(token);
		const other = await addSession(comparison);
		try {
			await activate(labels[0], "Resume which session?");
			const running = await waitFor("Resume starts the original transcript", () => {
				const meta = readMeta(id);
				return meta?.status === "idle" && meta.ompSessionFile === transcript ? meta : undefined;
			});
			assert.ok(pidAlive(running.pid));
			const opened = subjectTabs();
			if (opened.length) await vscode.window.tabGroups.close(opened);
			await activate(labels[1], "Stop which session?");
			await waitFor("Stop exits the selected host", () => readMeta(id)?.status === "stopped" && !pidAlive(running.pid));
			await activate(labels[2], "Delete which stopped session?");
			await workbench.confirm("Remove", subject);
			await waitFor("Remove deletes the session record", () => !readMeta(id));
			await workbench.waitForNativeControl(sessionLabels, subject, false);
			assert.ok(fs.readFileSync(transcript, "utf8").includes(token));
			assert.equal(readMeta(other)?.status, "stopped");
		} finally {
			if (hostPids(id).length) {
				await vscode.commands.executeCommand("ompPilot.stopSession", id);
				await waitFor("inline lifecycle fixture host exited", () => hostPids(id).length === 0);
			}
		}
	}

	it("resumes, stops, and removes the selected session through inline Sessions actions", () => checkLifecycle(async label => {
		await showSessions();
		await sessionInline(label);
	}));

	it("resumes, stops, and removes the selected session through Command Palette pickers", () => checkLifecycle(async (label, picker) => {
		await clickPaletteCommand(label);
		await workbench.pickByPlaceholder(picker, subject);
	}));

	async function pickLifecycleFromCenter(label: string): Promise<void> {
		await chooseCenterCommand(label);
	}

	it("resumes, stops, and removes the selected session through Command Center pickers", () => checkLifecycle(async (label, picker) => {
		await pickLifecycleFromCenter(label);
		await workbench.pickByPlaceholder(picker, subject);
	}));

	for (const [placement, activate] of [["Command Palette", clickPaletteCommand], ["Command Center", pickLifecycleFromCenter]] as const) {
		it(`falls back to choosing a session for the bulk lifecycle commands from ${placement}`, () => checkLifecycle(async (label, picker) => {
			await vscode.commands.executeCommand("workbench.view.explorer");
			await vscode.commands.executeCommand("workbench.explorer.fileView.focus");
			await workbench.waitForNativeControl(sessionLabels, subject, false);
			await activate(label);
			await workbench.pickByPlaceholder(picker, subject);
		}, ["Resume Selected Sessions", "Stop Selected Sessions", "Remove Selected Stopped Sessions…"]));
	}

	for (const surface of ["sidebar", "editor"] as const) it(`resumes the same transcript and draft in the ${surface} despite the opposite default`, async () => {
		const token = `Retained ${surface} Session actions transcript.`;
		const { id, transcript } = await addTranscript(token);
		const originalTranscript = fs.readFileSync(transcript, "utf8");
		const config = vscode.workspace.getConfiguration("ompPilot");
		const settingTarget = vscode.ConfigurationTarget.Workspace;
		const originalLocation = config.inspect<string>("chatLocation")?.workspaceValue;
		await vscode.commands.executeCommand("workbench.view.explorer");
		await joinEditorGroups();
		const exercise = async () => {
			await workbench.waitForRestoredAssistant(token);
			await workbench.waitForWebview("the saved transcript is read-only and offers Resume", `
				return doc.querySelector('vscode-textarea.input')?.disabled === true
					&& !!doc.querySelector('.banner vscode-button')?.checkVisibility();
			`, true);
			await workbench.activateChatControl(".banner vscode-button", "Resume");
			const before = await waitFor("resumed chat host with the saved transcript", () => {
				const meta = readMeta(id);
				return meta?.status === "idle" && meta.permissionState?.status === "ready" && meta.ompSessionFile === transcript ? meta : undefined;
			});
			await workbench.waitForWebview("resumed chat still owns focus and has an enabled composer", `
				return doc.hasFocus() && doc.querySelector('vscode-textarea.input')?.disabled === false;
			`, true);
			assert.equal(subjectTabs().length, surface === "editor" ? 1 : 0);
			if (surface === "editor") await workbench.waitForNativeControl(".part.sidebar .pane-header h3.title", "Chat", false);
			const draft = `Unsent ${surface} draft across Resume`;
			await workbench.waitForWebview("focus the existing composer to write an unsent draft", `
				const field = doc.querySelector('vscode-textarea.input')?.shadowRoot?.querySelector('textarea');
				if (!field || field.disabled) return false;
				field.focus();
				return doc.hasFocus() && field.matches(':focus');
			`, true);
			await workbench.insertText(draft);
			await workbench.waitForDraft(draft);
			await workbench.chooseChatSessionAction("Stop session");
			await waitFor("chat session host stopped", () => readMeta(id)?.status === "stopped" && !pidAlive(before.pid));
			assert.equal(readMeta(id)?.ompSessionFile, before.ompSessionFile);
			await workbench.waitForDraft(draft);
			await workbench.activateChatControl(".session-menu:not([open]) > summary", "Session actions");
			await workbench.chooseChatSessionAction("Resume session");
			const after = await waitFor("same chat session resumed again", () => {
				const meta = readMeta(id);
				return meta?.status === "idle" && meta.permissionState?.status === "ready" ? meta : undefined;
			});
			await workbench.waitForWebview("original focused surface kept its enabled, unsent draft", `
				const input = doc.querySelector('vscode-textarea.input');
				return doc.hasFocus() && input?.disabled === false && input.value === ${JSON.stringify(draft)};
			`, true);
			assert.equal(subjectTabs().length, surface === "editor" ? 1 : 0);
			if (surface === "editor") await workbench.waitForNativeControl(".part.sidebar .pane-header h3.title", "Chat", false);
			assert.equal(after.ompSessionFile, before.ompSessionFile);
			assert.equal(after.ompSessionId, before.ompSessionId);
			assert.equal(fs.readFileSync(transcript, "utf8"), originalTranscript, "Resume must not send the draft or rewrite the transcript");
			if (surface === "sidebar") await workbench.chooseChatSessionAction("Close session");
		};
		try {
			await config.update("chatLocation", surface === "sidebar" ? "editor" : "sidebar", settingTarget);
			await vscode.commands.executeCommand(surface === "sidebar" ? "ompPilot.openInSidebar" : "ompPilot.openInEditor", id);
			if (surface === "sidebar") await workbench.withRoomForSidebarChat(exercise);
			else {
				await waitFor("the stopped editor chat is the active editor tab", () => subjectTabs().some(tab => tab.isActive));
				await workbench.waitForNativeControl(".part.sidebar .pane-header h3.title", "Chat", false);
				await exercise();
			}
		} finally {
			await config.update("chatLocation", originalLocation, settingTarget);
			if (readMeta(id)?.status !== "stopped") {
				await vscode.commands.executeCommand("ompPilot.stopSession", id);
				await waitFor("chat lifecycle fixture stopped", () => readMeta(id)?.status === "stopped");
			}
		}
	});

	async function checkHostUpgrade(launchUpgrade: () => Promise<void>, deferred = false): Promise<void> {
		const extension = vscode.extensions.getExtension("allworldit.omp-pilot");
		const omp = vscode.workspace.getConfiguration("ompPilot").get<string>("path");
		assert.ok(extension && omp, "expected the installed extension and the fixture OMP executable");
		const hostScript = path.join(extension.extensionPath, "out", "host.js");
		const currentVersion = readHostVersion(hostScript);
		const outdatedVersion = "0.0.0";
		assert.notEqual(currentVersion, outdatedVersion);
		const token = `retained after host upgrade ${randomUUID()}`;
		const { id, transcript } = await addTranscript(token, fixture);
		workbench.close();
		workbench = await Workbench.connect({ cwd: fixture });
		const waitForReply = (text: string) => workbench.waitForWebview(`visible retained assistant response: ${text}`, `
			return [...doc.querySelectorAll('.transcript .msg.assistant:not([data-agent-id])')].some(row =>
				row.checkVisibility() && row.textContent.includes(${JSON.stringify(text)}));
		`, true);
		const ompSessionId = readMeta(id)?.ompSessionId;
		assert.ok(ompSessionId);
		let originalOmpPid: number | undefined;
		const doctorTabs = () => vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab =>
			tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith("ompPilot.doctor"));
		const originalDoctorTabs = new Set(doctorTabs());
		try {
			// Leave an existing Doctor report in the background while upgrading from chat.
			await vscode.commands.executeCommand("ompPilot.doctor");
			await waitFor("Doctor report opened before the host upgrade", () => doctorTabs().some(tab => tab.isActive));
			// Let the real host write its own metadata, including the deliberately old version.
			launchHost({ hostScript, omp, hostVersion: outdatedVersion, extraArgs: [] }, { id, cwd: fixture, resumeFile: transcript });
			const before = await waitFor("outdated fixture host ready", () => {
				const meta = readMeta(id);
				return meta?.status === "idle" && meta.permissionState?.status === "ready" ? meta : undefined;
			});
			originalOmpPid = before.ompPid;
			assert.ok(pidAlive(before.pid), "the outdated host must be running");
			assert.equal(before.hostVersion, outdatedVersion);
			assert.equal(before.ompSessionFile, transcript);
			assert.equal(before.ompSessionId, ompSessionId);

			await vscode.commands.executeCommand("ompPilot.refresh");
			await showSessions();
			await sessionMenu("Open in Editor Tab");
			const selected = await waitFor("upgrade fixture transcript selected", () => subjectTabs().find(tab => tab.isActive));
			await workbench.waitForRootActivity("ready");
			await waitForReply(token);

			if (deferred) {
				await workbench.sendComposerMessage("ask");
				await waitFor("the fixture turn is waiting for an answer", () => readMeta(id)?.status === "waiting");
			}
			await launchUpgrade();
			if (deferred) {
				await workbench.waitForNotification(`Upgraded 0 of 0 idle session(s) to host ${currentVersion}. 1 busy session(s) will restart when idle.`);
				assert.equal(readMeta(id)?.pid, before.pid);
				assert.equal(readMeta(id)?.status, "waiting");
				// Release the deterministic fixture turn only after checking the upgrade is deferred.
				const { client, snapshot } = await HostClient.connect(before.socket, "e2e-deferred-upgrade");
				try {
					const pending = snapshot.pendingUi.find(request => request.method === "ask");
					assert.ok(pending);
					client.send({ t: "ui_response", res: { id: pending.id, answers: [{ id: "q1", selectedOptions: ["beta"] }] } });
				} finally {
					client.close();
				}
			}
			const after = await waitFor("replacement host ready for the selected session", () => {
				const meta = readMeta(id);
				return meta?.status === "idle" && meta.permissionState?.status === "ready" && meta.pid > 0 && meta.pid !== before.pid ? meta : undefined;
			});
			await waitFor("outdated host exited", () => !pidAlive(before.pid));
			assert.ok(pidAlive(after.pid), "the replacement host must be running");
			assert.equal(after.hostVersion, currentVersion);
			assert.equal(after.id, id);
			assert.equal(after.ompSessionFile, transcript);
			assert.equal(after.ompSessionId, ompSessionId);
			await workbench.waitForRootActivity("ready");
			await waitForReply(token);
			if (deferred) await waitForReply("chose beta");
			assert.equal(vscode.window.tabGroups.activeTabGroup.activeTab, selected, "upgrade must keep the same transcript tab selected");
		} finally {
			try {
				const signaled = new Set<number>();
				const ompPids = new Set([originalOmpPid]);
				await waitFor("upgrade fixture host and OMP processes exited", () => {
					ompPids.add(readMeta(id)?.ompPid);
					// The session ID also identifies a replacement that has not published metadata yet.
					const hosts = hostPids(id);
					for (const pid of hosts) {
						if (signaled.has(pid)) continue;
						try {
							process.kill(pid, "SIGTERM");
						} catch (err) {
							if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
						}
						signaled.add(pid);
					}
					return hosts.length === 0 && [...ompPids].every(pid => !pidAlive(pid));
				});
			} finally {
				await vscode.window.tabGroups.close([...subjectTabs(), ...doctorTabs().filter(tab => !originalDoctorTabs.has(tab))]);
			}
		}
	}

	it("upgrades an outdated session host from the Sessions row without changing the selected transcript", () =>
		checkHostUpgrade(() => sessionMenu("Upgrade Session Host")));

	it("upgrades an outdated idle host with Upgrade All Session Hosts", () =>
		checkHostUpgrade(() => clickPaletteCommand("Upgrade All Session Hosts")));

	it("defers Upgrade All Session Hosts until the pending question completes", () =>
		checkHostUpgrade(() => clickPaletteCommand("Upgrade All Session Hosts"), true));

	it("upgrades an outdated idle host from Command Center", () =>
		checkHostUpgrade(() => chooseCenterCommandFromSessions("Upgrade All Session Hosts")));

	it("starts from the Sessions toolbar, reopens from the status bar, and stops and resumes from the row menu", async () => {
		const previous = new Set(sessionIds());
		await vscode.commands.executeCommand("ompPilot.sessions.focus");
		await workbench.useNativeControl(viewActions, "New Session");
		const id = await waitFor("session created by the toolbar", () => sessionIds().find(candidate => !previous.has(candidate)));
		sessions.push(id);
		try {
			const meta = await waitFor("new session is ready", () => {
				const current = readMeta(id);
				return current?.status === "idle" ? current : undefined;
			});
			assert.equal(meta.cwd, workspace);
			const { client } = await HostClient.connect(meta.socket, "e2e-native-status-bar");
			try {
				client.send({ t: "rename", title: subject });
				await waitFor("unique session title on its editor tab", () => subjectTabs().length === 1);
			} finally {
				client.close();
			}
			await vscode.window.tabGroups.close(subjectTabs());
			await workbench.useNativeControl('.statusbar-item-label[aria-label^="OMP Pilot, "]');
			await workbench.pickByPlaceholder("Open omp session", subject);
			await waitFor("status bar reopened the selected session", () => subjectTabs().some(tab => tab.isActive));
			await workbench.waitForDraft("");
			await vscode.window.tabGroups.close(subjectTabs());
			await clickPaletteCommand("Open Session…");
			await workbench.pickByPlaceholder("Open omp session", subject);
			await waitFor("Command Palette reopened the same session", () => subjectTabs().some(tab => tab.isActive));
			assert.equal(readMeta(id)?.pid, meta.pid);

			await showSessions();
			await sessionMenu("Set Permission Mode…");
			await workbench.pickByPlaceholder("Native OMP approval policy (Plan adds a read-only tool gate)", "Plan");
			await waitFor("running session acknowledges Plan mode", () => {
				const current = readMeta(id);
				return current?.permissionMode === "plan" && current.permissionState?.status === "ready";
			});
			assert.equal(readMeta(id)?.ompPid, meta.ompPid, "permission changes should not restart the OMP process");
			await sessionMenu("Stop Session");
			await waitFor("host stopped from the Sessions row", () => readMeta(id)?.status === "stopped");
			await waitFor("original host exited", () => hostPids(id).length === 0);
			await sessionMenu("Resume Session");
			const resumed = await waitFor("Sessions row resumes the stopped transcript", () => {
				const current = readMeta(id);
				return current?.status === "idle" && current.permissionMode === "plan" && current.permissionState?.status === "ready" ? current : undefined;
			});
			assert.notEqual(resumed.pid, meta.pid);
			assert.equal(resumed.ompSessionFile, meta.ompSessionFile);
			await workbench.waitForRootActivity("ready");
		} finally {
			if (readMeta(id)?.status !== "stopped") {
				await vscode.commands.executeCommand("ompPilot.stopSession", id);
				await waitFor("toolbar fixture stopped", () => readMeta(id)?.status === "stopped");
			}
		}
	});

	async function checkNewSession(activate: (label: string) => Promise<void>): Promise<void> {
		const previous = new Set(sessionIds());
		const previousTabs = new Set(vscode.window.tabGroups.all.flatMap(group => group.tabs));
		await activate("New Session");
		const id = await waitFor("palette creates a managed session", () => sessionIds().find(candidate => !previous.has(candidate)));
		sessions.push(id);
		try {
			const ready = await waitFor("palette starts a ready host and opens its chat", () => {
				const meta = readMeta(id);
				const active = vscode.window.tabGroups.activeTabGroup.activeTab;
				return meta?.status === "idle" && meta.permissionState?.status === "ready" && active && !previousTabs.has(active) && active.input instanceof vscode.TabInputWebview && active.label === meta.title ? meta : undefined;
			});
			assert.equal(ready.cwd, workspace);
			assert.ok(pidAlive(ready.pid));
		} finally {
			await vscode.commands.executeCommand("ompPilot.stopSession", id);
			await waitFor("palette fixture host exits", () => hostPids(id).length === 0);
			await vscode.window.tabGroups.close(vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab => !previousTabs.has(tab) && tab.input instanceof vscode.TabInputWebview));
		}
	}

	it("starts a workspace session from New Session in the Command Palette", () => checkNewSession(clickPaletteCommand));
	it("starts a workspace session from New Session in the Command Center", () => checkNewSession(chooseCenterCommand));

	const launchFlags = [
		["Plan first", "--plan-yolo"], ["Advisor", "--advisor"], ["Prewalk", "--prewalk"],
		["No LSP", "--no-lsp"], ["No extensions", "--no-extensions"], ["No skills", "--no-skills"], ["No rules", "--no-rules"],
	] as const;

	type LaunchOptions = { selectFlags?: boolean; goal?: string };

	async function chooseLaunchOptions({ selectFlags, goal }: LaunchOptions = {}): Promise<void> {
		await workbench.pickByPlaceholder("Model", "Fake Mini");
		await workbench.pickByPlaceholder("Thinking level", "off");
		await workbench.pickByPlaceholder("Native OMP approval policy (Plan adds a read-only tool gate)", "Ask");
		if (selectFlags) {
			const options = '.quick-input-widget .quick-input-list .quick-input-list-label .label-name';
			for (const [label] of launchFlags) await workbench.useNativeControl(options, label);
		}
		await workbench.quickInput("New omp session (4/6)", { key: "Enter" });
		await workbench.quickInput("New omp session (5/6)", goal ? { text: `  ${goal}  ` } : { key: "Enter" });
		await workbench.quickInput("New omp session (6/6)", { text: selectFlags ? "--max-time 1h" : "--no-rules" });
	}

	async function checkConfiguredLaunch(expectedCwd: string, openOptions: () => Promise<void>, options: LaunchOptions = {}): Promise<void> {
		const previous = new Set(sessionIds());
		const previousTabs = new Set(vscode.window.tabGroups.all.flatMap(group => group.tabs));
		await openOptions();
		await chooseLaunchOptions(options);
		const id = await waitFor("configured session created", () => sessionIds().find(candidate => !previous.has(candidate)));
		sessions.push(id);
		try {
			const meta = await waitFor("configured session ready", () => {
				const current = readMeta(id);
				return current?.status === "idle" && current.ompPid && current.permissionState?.status === "ready" ? current : undefined;
			});
			assert.equal(meta.cwd, expectedCwd);
			assert.equal(meta.permissionMode, "ask");
			const startup = fs.readFileSync(env("FAKE_OMP_LOG"), "utf8").split("\n").filter(Boolean)
				.map(line => JSON.parse(line) as { kind: string; pid: number; cwd?: string; argv?: string[] })
				.find(entry => entry.kind === "argv" && entry.pid === meta.ompPid);
			assert.ok(startup?.argv && startup.cwd, "expected OMP to start with the selected options");
			const { argv: args, cwd } = startup;
			assert.equal(fs.realpathSync(cwd), fs.realpathSync(expectedCwd));
			assert.equal(args[args.indexOf("--model") + 1], "fake/fake-mini");
			assert.equal(args[args.indexOf("--thinking") + 1], "off");
			assert.ok(args.includes("--no-rules"));
			if (options.selectFlags) {
				for (const [, flag] of launchFlags) assert.ok(args.includes(flag), `selected option did not reach fixture OMP: ${flag}`);
				assert.equal(args[args.indexOf("--max-time") + 1], "1h");
			}
			if (options.goal) {
				const title = await waitFor("selected session displays the launch goal title", () => {
					const current = readMeta(id)?.title;
					return current?.startsWith("Goal:") ? current : undefined;
				});
				const chat = await Workbench.connect(title);
				try {
					await chat.waitForWebview("the selected chat shows the exact active launch goal", `
						return [...doc.querySelectorAll('.footer .pill')].some(pill =>
							pill.checkVisibility() && pill.title === ${JSON.stringify(options.goal)} && pill.textContent === 'goal: active');
					`);
				} finally {
					chat.close();
				}
			}
		} finally {
			await vscode.commands.executeCommand("ompPilot.stopSession", id);
			await waitFor("configured session stopped", () => readMeta(id)?.status === "stopped");
			const opened = vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab => !previousTabs.has(tab) && tab.input instanceof vscode.TabInputWebview);
			await vscode.window.tabGroups.close(opened);
		}
	}

	it("launches the Explorer folder with the selected session options", () =>
		checkConfiguredLaunch(fixture, () => explorerFolderMenu("New Session with Options…")));

	it("launches the workspace with options selected through the Sessions toolbar", () =>
		checkConfiguredLaunch(workspace, async () => {
			await vscode.commands.executeCommand("ompPilot.sessions.focus");
			await workbench.waitForNativeListSettled('.pane-header:has([aria-label="Sessions actions"])');
			await workbench.useNativeControl(sessionOverflow);
			await workbench.chooseNativeMenu("New Session with Options…");
		}, { selectFlags: true }));

	it("launches the workspace with options selected through the Command Palette", () =>
		checkConfiguredLaunch(workspace, () => clickPaletteCommand("New Session with Options…")));

	it("launches the workspace with options and an active goal selected through the Command Center", () =>
		checkConfiguredLaunch(workspace, () => chooseCenterCommand("New Session with Options…"), { goal: "Check the launch goal fixture" }));

	it("launches from a project row with and without custom session options", async () => {
		await gitOk(fixture, ["init", "--quiet", "--initial-branch=main"]);
		const nested = path.join(fixture, "nested");
		fs.mkdirSync(nested);
		await vscode.workspace.getConfiguration("ompPilot").update("groupBy", "project", global);
		await addSession(subject, nested);
		const project = path.basename(fixture);
		for (const configure of [false, true]) {
			await showSessions();
			const previous = new Set(sessionIds());
			const previousTabs = new Set(vscode.window.tabGroups.all.flatMap(group => group.tabs));
			if (configure) {
				await sessionMenu("New Session with Options…", project);
				await chooseLaunchOptions();
			} else {
				await workbench.useNativeControl(sessionLabels, project, "hover");
				await workbench.useNativeControl(`${treeRows("Sessions")}:hover .action-label`, "New Session");
			}
			const id = await waitFor("project row created a session", () => sessionIds().find(candidate => !previous.has(candidate)));
			sessions.push(id);
			try {
				const meta = await waitFor("project row opened a ready session", () => {
					const current = readMeta(id);
					return current?.status === "idle" && current.permissionState?.status === "ready" ? current : undefined;
				});
				assert.equal(meta.cwd, fixture, "launch from the project root, not its nested session or workspace root");
				if (configure) {
					assert.equal(meta.permissionMode, "ask");
					await workbench.waitForWebview("configured project chat shows Fake Mini", `
						return doc.querySelector('.model-setting .setting-value')?.textContent === 'Fake Mini';
					`);
				}
			} finally {
				await vscode.commands.executeCommand("ompPilot.stopSession", id);
				await waitFor("project fixture host exited", () => hostPids(id).length === 0);
				const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab => !previousTabs.has(tab) && tab.input instanceof vscode.TabInputWebview);
				if (tabs.length) await vscode.window.tabGroups.close(tabs);
			}
		}
	});

	async function checkLaunchDefaults(activate: (label: string) => Promise<void>): Promise<void> {
		const original = readLauncherSettings();
		const previous = new Set(sessionIds());
		const previousTabs = new Set(vscode.window.tabGroups.all.flatMap(group => group.tabs));
		let started: string | undefined;
		try {
			await activate("Set Default Model for New Sessions…");
			await workbench.pickByPlaceholder("Model", "Fake Mini");
			await waitFor("default model saved", () => readLauncherSettings().model === "fake/fake-mini");
			await activate("Set Default Permission Mode for New Sessions…");
			await workbench.pickByPlaceholder("Native OMP approval policy (Plan adds a read-only tool gate)", "Ask");
			await waitFor("default permission mode saved", () => readLauncherSettings().mode === "ask");
			await vscode.commands.executeCommand("ompPilot.sessions.focus");
			await workbench.useNativeControl(viewActions, "New Session");
			const id = started = await waitFor("new session inherits machine defaults", () => sessionIds().find(candidate => !previous.has(candidate)));
			sessions.push(id);
			await waitFor("new host acknowledges the default permission mode", () => {
				const meta = readMeta(id);
				return meta?.status === "idle" && meta.permissionMode === "ask" && meta.permissionState?.status === "ready";
			});
			await workbench.waitForWebview("new chat shows the default Fake Mini model", `
				return doc.querySelector('.model-setting .setting-value')?.textContent === 'Fake Mini';
			`);
		} finally {
			writeLauncherSettings({ model: original.model, mode: original.mode });
			if (started) {
				await vscode.commands.executeCommand("ompPilot.stopSession", started);
				const id = started;
				await waitFor("default settings fixture host exited", () => hostPids(id).length === 0);
			}
			const opened = vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab => !previousTabs.has(tab) && tab.input instanceof vscode.TabInputWebview);
			if (opened.length) await vscode.window.tabGroups.close(opened);
		}
	}

	it("applies default model and permission choices from the Command Palette to new sessions", () => checkLaunchDefaults(clickPaletteCommand));
	it("applies default model and permission choices from the Command Center to new sessions", () => checkLaunchDefaults(chooseCenterCommand));

	async function checkCopyModelId(activate: (label: string) => Promise<void>): Promise<void> {
		const clipboard = await vscode.env.clipboard.readText();
		try {
			await vscode.env.clipboard.writeText("");
			await activate("Browse Models…");
			await workbench.pickByPlaceholder("2 models — pick one to start a session with it or copy its id", "Fake Mini");
			await workbench.pickByPlaceholder("fake/fake-mini", "Copy Model Id");
			await waitFor("clipboard contains the chosen provider and model", async () => await vscode.env.clipboard.readText() === "fake/fake-mini");
		} finally {
			await vscode.env.clipboard.writeText(clipboard);
		}
	}

	it("browses native OMP models and copies the selected provider-qualified ID from the Command Palette", () => checkCopyModelId(clickPaletteCommand));
	it("browses native OMP models and copies the selected provider-qualified ID from the Command Center", () => checkCopyModelId(chooseCenterCommand));

	async function checkLaunchSelectedModel(activate: (label: string) => Promise<void>): Promise<void> {
		const previous = new Set(sessionIds());
		const previousTabs = new Set(vscode.window.tabGroups.all.flatMap(group => group.tabs));
		await activate("Browse Models…");
		await workbench.pickByPlaceholder("2 models — pick one to start a session with it or copy its id", "Fake Mini");
		await workbench.pickByPlaceholder("fake/fake-mini", "New Session with This Model");
		const id = await waitFor("new session created from the chosen model", () => sessionIds().find(candidate => !previous.has(candidate)));
		sessions.push(id);
		try {
			await workbench.waitForWebview("fresh chat shows the selected model", `
				return doc.querySelector('.model-setting .setting-value')?.textContent === 'Fake Mini';
			`);
			const meta = await waitFor("model browser host is ready", () => {
				const current = readMeta(id);
				return current?.status === "idle" && current.ompPid && current.permissionState?.status === "ready" ? current : undefined;
			});
			const startup = fs.readFileSync(env("FAKE_OMP_LOG"), "utf8").trim().split("\n")
				.map(line => JSON.parse(line) as { kind: string; pid: number; argv?: string[] })
				.find(entry => entry.kind === "argv" && entry.pid === meta.ompPid);
			assert.ok(startup?.argv);
			assert.ok(startup.argv.includes("--model"));
			assert.equal(startup.argv[startup.argv.indexOf("--model") + 1], "fake/fake-mini");
		} finally {
			await vscode.commands.executeCommand("ompPilot.stopSession", id);
			await waitFor("model browser session stopped", () => readMeta(id)?.status === "stopped");
			await vscode.window.tabGroups.close(vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab => !previousTabs.has(tab) && tab.input instanceof vscode.TabInputWebview));
		}
	}

	it("launches a fresh chat with the model selected in Browse Models via Command Palette", () => checkLaunchSelectedModel(clickPaletteCommand));
	it("launches a fresh chat with the model selected in Browse Models via Command Center", () => checkLaunchSelectedModel(chooseCenterCommand));

	async function checkSnapshotCleanup(activate: (label: string) => Promise<void>): Promise<void> {
		const { id, transcript } = await addTranscript("Keep this assistant reply after cleanup.");
		const meta = readMeta(id);
		assert.ok(meta);
		const metaFile = path.join(sessionDir(id), "meta.json");
		fs.writeFileSync(metaFile, JSON.stringify({ ...meta, updatedAt: Date.now() - 90 * 86_400_000 }));
		const recent = await addSession(comparison);
		const oldBlob = path.join(sessionDir(id), "blobs", "old-snapshot");
		const recentBlob = path.join(sessionDir(recent), "blobs", "recent-snapshot");
		for (const file of [oldBlob, recentBlob]) {
			fs.mkdirSync(path.dirname(file));
			fs.writeFileSync(file, ["snapshot content", ""].join("\n"));
		}
		const saved = fs.readFileSync(transcript);
		for (const action of ["Cancel", "Delete Snapshots"]) {
			await activate("Clean Up File Snapshots…");
			await workbench.quickInput("Clean up file snapshots", { text: "30" });
			await workbench.confirm(action, subject);
			if (action === "Cancel") assert.ok(fs.existsSync(oldBlob));
		}
		await waitFor("confirmed cleanup removed the old session's snapshots", () => !fs.existsSync(oldBlob));
		assert.ok(fs.existsSync(recentBlob));
		assert.equal(readMeta(id)?.id, id);
		assert.deepEqual(fs.readFileSync(transcript), saved);
	}

	it("cleans up only old snapshots and keeps the saved transcript via Command Palette", () => checkSnapshotCleanup(clickPaletteCommand));
	it("cleans up only old snapshots and keeps the saved transcript via Command Center", () => checkSnapshotCleanup(chooseCenterCommand));

	for (const [command, argv, action, input, scope] of [
		["Log In to a Model Provider", ["login"]],
		["Run omp Setup", ["setup"]],
		["Update omp", ["update"]],
		["Cleanse Project Diagnostics…", ["cleanse", "fixture diagnostics"], undefined, ["What should omp detect and fix? Leave empty to choose from the checkers it discovers.", "fixture diagnostics"]],
		["Manage Plugins…", ["plugin", "install", "@fixture/local-plugin"], "Install Plugin…", ["Plugin to install", "@fixture/local-plugin"]],
		["Manage Plugins…", ["plugin", "uninstall", "local-plugin"], "Uninstall Plugin…", ["Plugin to uninstall", "local-plugin"]],
		["Manage Plugins…", ["plugin", "upgrade"], "Upgrade Plugins"],
		["Manage Plugins…", ["plugin", "doctor"], "Check Plugins (Doctor)"],
		["Manage Skills…", ["skill", "install", "--global", "@fixture/local-skill"], "Install Skill…", ["Skill to install", "@fixture/local-skill"], ["Install for…", "All Projects"]],
		["Manage Skills…", ["skill", "update"], "Update Skills", undefined, ["Update for…", "This Project"]],
		["Manage Skills…", ["skill", "uninstall", "--global", "@fixture/local-skill"], "Uninstall Skill…", ["Skill to uninstall", "@fixture/local-skill"], ["Uninstall for…", "All Projects"]],
	] as const) {
		async function checkMaintenance(activate: (label: string) => Promise<void>): Promise<void> {
			const previous = new Set(vscode.window.terminals);
			const log = env("FAKE_OMP_LOG");
			const start = fs.existsSync(log) ? fs.statSync(log).size : 0;
			const terminalName = `omp ${action ? argv.slice(0, 2).join(" ") : argv[0]}`;
			function wasDispatched(): boolean {
				if (!fs.existsSync(log)) return false;
				return fs.readFileSync(log).subarray(start).toString("utf8").split("\n").filter(Boolean).some(line => {
					const entry = JSON.parse(line) as { kind: string; cwd?: string; argv?: string[] };
					return entry.kind === "argv" && entry.cwd === workspace && JSON.stringify(entry.argv) === JSON.stringify(argv);
				});
			}
			try {
				if (command === "Update omp") {
					await activate(command);
					await workbench.confirm("Cancel", "Run omp's native updater?");
					assert.ok(!vscode.window.terminals.some(terminal => !previous.has(terminal) && terminal.name === terminalName));
					assert.ok(!wasDispatched());
				}
				await activate(command);
				if (command === "Update omp") await workbench.confirm("Update", "Run omp's native updater?");
				if (action) await workbench.pickByPlaceholder(`omp ${argv[0]}s`, action);
				if (input) await workbench.quickInput(input[0], { text: input[1] });
				if (scope) await workbench.pickByPlaceholder(scope[0], scope[1]);
				await waitFor(`new ${terminalName} terminal`, () => vscode.window.terminals.some(terminal => !previous.has(terminal) && terminal.name === terminalName));
				await waitFor(`${terminalName} dispatches its chosen arguments in the workspace`, wasDispatched);
			} finally {
				for (const terminal of vscode.window.terminals) if (!previous.has(terminal) && terminal.name === terminalName) terminal.dispose();
			}
		}
		it(`dispatches the fixture CLI from the ${action ?? command} maintenance action via Command Palette`, () => checkMaintenance(clickPaletteCommand));
		it(`dispatches the fixture CLI from the ${action ?? command} maintenance action via Command Center`, () => checkMaintenance(chooseCenterCommand));
	}

	for (const [command, option, file, text, query] of [
		["Manage Plugins…", ["omp plugins", "List Installed Plugins"], "omp plugin list.txt", "@fixture/local-plugin"],
		["Manage Skills…", ["omp skills", "List Skills"], "omp skill list.txt", "@fixture/local-skill"],
		["Manage Skills…", ["omp skills", "Search Skills…"], "omp skill search.txt", "@fixture/query", "query"],
	] as const) {
		async function checkOutput(activate: (label: string) => Promise<void>): Promise<void> {
			await activate(command);
			if (option) await workbench.pickByPlaceholder(option[0], option[1]);
			if (query) await workbench.quickInput("Search the skills registry (skills.omp.sh)", { text: query });
			const tab = await waitFor(`open ${file} with fixture CLI output`, () => {
				const active = vscode.window.tabGroups.activeTabGroup.activeTab;
				return active?.input instanceof vscode.TabInputText && active.input.uri.path === `/${file}` && vscode.window.activeTextEditor?.document.getText() === text ? active : undefined;
			});
			await vscode.window.tabGroups.close(tab);
		}
		it(`shows native CLI output from ${option[1]} via Command Palette`, () => checkOutput(clickPaletteCommand));
		it(`shows native CLI output from ${option[1]} via Command Center`, () => checkOutput(chooseCenterCommand));
	}

	for (const [command, file, text] of [
		["Show Provider Usage Limits", "omp usage.txt", "Fixture provider: 42 requests remaining"],
		["Show Usage Statistics", "omp stats.txt", "Fixture statistics: 8 completed turns"],
	] as const) {
		for (const [placement, activate] of [["Command Palette", clickPaletteCommand], ["Command Center", chooseCenterCommand]] as const) {
			it(`shows native CLI output from ${command} via ${placement}`, async () => {
				await activate(command);
				const tab = await waitFor(`open ${file} with fixture CLI output`, () => {
					const active = vscode.window.tabGroups.activeTabGroup.activeTab;
					return active?.input instanceof vscode.TabInputText && active.input.uri.path === `/${file}` && vscode.window.activeTextEditor?.document.getText() === text ? active : undefined;
				});
				await vscode.window.tabGroups.close(tab);
			});
		}
	}

	async function checkCopyInstall(activate: (label: string) => Promise<void>): Promise<void> {
		const clipboard = await vscode.env.clipboard.readText();
		const terminals = [...vscode.window.terminals];
		try {
			await vscode.env.clipboard.writeText("");
			await activate("Install omp…");
			await workbench.confirm("Copy Command", "Install omp");
			await waitFor("clipboard contains the native OMP package install command", async () => {
				const command = await vscode.env.clipboard.readText();
				return /\b(?:bun|npm)\b.*@oh-my-pi\/pi-coding-agent/.test(command);
			});
			assert.deepEqual([...vscode.window.terminals], terminals);
		} finally {
			await vscode.env.clipboard.writeText(clipboard);
		}
	}

	it("copies the install command without running an installer via Command Palette", () => checkCopyInstall(clickPaletteCommand));
	it("copies the install command without running an installer via Command Center", () => checkCopyInstall(chooseCenterCommand));

	async function checkSchedulerMaintenance(activate: (label: string) => Promise<void>): Promise<void> {
		async function serverPid(): Promise<number | undefined> {
			const client = await ServerClient.connect();
			if (!client) return undefined;
			try {
				return (await client.request("ping", {}, 3000)).pid;
			} finally {
				client.close();
			}
		}
		assert.equal(await serverPid(), undefined, "desktop fixture should not auto-start the server");
		try {
			await activate("Start omp-pilot Server");
			const before = await waitFor("started scheduler responds over its private socket", serverPid);
			assert.ok(pidAlive(before));
			await activate("Restart omp-pilot Server");
			const after = await waitFor("replacement scheduler responds over its private socket", async () => {
				const pid = await serverPid();
				return pid !== before ? pid : undefined;
			});
			assert.ok(pidAlive(after));
			await waitFor("the original scheduler exited", () => !pidAlive(before));
			await activate("Show omp-pilot Status in Output");
			const desktop = await DevTools.connect();
			try {
				async function waitForStatusOutput(label: string): Promise<void> {
					let output: string | undefined;
					await waitFor(label, async () => {
						const found = await desktop.request<{ result?: { value?: string } }>("Runtime.evaluate", {
							expression: `(() => {
								const editor = document.querySelector('.part.panel .view-lines');
								return editor?.checkVisibility() ? editor.textContent.replaceAll('\\u00a0', ' ') : undefined;
							})()`,
							returnByValue: true,
						});
						output = found.result?.value;
						return output?.includes('"maxConcurrent":') && output.includes('"server": true');
					}, 5_000).catch((error: unknown) => {
						throw new Error(`${String(error)}; rendered Output: ${JSON.stringify(output)}`, { cause: error });
					});
				}
				await waitForStatusOutput("Output shows the scheduler's live status");
				await vscode.commands.executeCommand("workbench.action.closePanel");
				await activate("Show Output");
				await waitForStatusOutput("Show Output reopens the Pilot channel with the scheduler status");
			} finally {
				desktop.close();
				await vscode.commands.executeCommand("workbench.action.closePanel");
			}
		} finally {
			await stopServer();
			assert.equal(await serverPid(), undefined);
		}
	}

	it("starts, restarts, and inspects the disposable scheduler via Command Palette", () => checkSchedulerMaintenance(clickPaletteCommand));
	it("starts, restarts, and inspects the disposable scheduler via Command Center", () => checkSchedulerMaintenance(chooseCenterCommand));

	async function checkLoginServiceInstall(activate: (label: string) => Promise<void>): Promise<void> {
		assert.equal(os.homedir(), env("HOME"));
		const unit = serviceUnitPaths().systemd;
		assert.ok(!fs.existsSync(unit), "the disposable profile must not have an existing login service");
		const config = vscode.workspace.getConfiguration("ompPilot");
		const installSetting = "server.installService";
		const autoSetting = "server.autoStart";
		const installBefore = config.inspect<boolean>(installSetting)?.globalValue;
		const autoBefore = config.inspect<boolean>(autoSetting)?.globalValue;
		const oldPath = env("PATH");
		const manager = path.join(fixture, "systemctl");
		const calls = path.join(fixture, "systemctl.jsonl");
		fs.writeFileSync(manager, [
			"#!/usr/bin/env node",
			`require('node:fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + '\\n');`,
			"",
		].join("\n"), { mode: 0o700 });
		process.env.PATH = `${fixture}${path.delimiter}${oldPath}`;
		try {
			await config.update(autoSetting, false, global);
			await activate("Install omp-pilot Login Service");
			await workbench.confirm("Cancel", "Install OMP Pilot's login service?");
			assert.ok(!fs.existsSync(unit));
			assert.equal(config.inspect<boolean>(installSetting)?.globalValue, installBefore);
			await activate("Install omp-pilot Login Service");
			await workbench.confirm("Install", "Install OMP Pilot's login service?");
			await waitFor("login-service preference saved with a unit", () => config.inspect<boolean>(installSetting)?.globalValue === true && fs.existsSync(unit));
			const commands = fs.readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]);
			assert.deepEqual(commands.filter(args => args[1] === "daemon-reload" || args[1] === "enable"), [
				["--user", "daemon-reload"], ["--user", "enable", "--now", SYSTEMD_UNIT],
			]);
			const installed = fs.readFileSync(unit, "utf8");
			assert.ok(installed.includes(`OMP_PILOT_HOME=${env("OMP_PILOT_HOME")}`));
			assert.match(installed, /^ExecStart=.*server\.js"$/m);
		} finally {
			try {
				await config.update(installSetting, installBefore, global);
				if (fs.existsSync(unit)) await waitFor("disposable login service removed", () => !fs.existsSync(unit));
			} finally {
				process.env.PATH = oldPath;
				await config.update(autoSetting, autoBefore, global);
			}
		}
	}

	for (const [placement, activate] of [["Command Palette", clickPaletteCommand], ["Command Center", chooseCenterCommand]] as const) {
		it(`writes the login-service unit via ${placement} only after confirmation using the isolated service manager`, async function () {
			if (process.platform !== "linux") this.skip();
			await checkLoginServiceInstall(activate);
		});
	}

	async function checkOpenOmpConfig(activate: (label: string) => Promise<void>): Promise<void> {
		const file = path.join(env("HOME"), ".omp", "agent", "config.yml");
		const contents = ["# Open omp Config File fixture", ""].join("\n");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, contents, { flag: "wx" });
		try {
			await activate("Open omp Config File");
			const tab = await waitFor("native OMP config opened in the editor", () => {
				const active = vscode.window.tabGroups.activeTabGroup.activeTab;
				return active?.input instanceof vscode.TabInputText && active.input.uri.fsPath === file ? active : undefined;
			});
			const document = await waitFor("the config editor finishes opening", () => {
				const active = vscode.window.activeTextEditor?.document;
				return active?.uri.fsPath === file ? active : undefined;
			});
			assert.equal(document.getText(), contents);
			await vscode.window.tabGroups.close(tab);
		} finally {
			fs.rmSync(file);
		}
	}

	it("opens the disposable native OMP configuration from the Command Palette", () => checkOpenOmpConfig(clickPaletteCommand));
	it("opens the disposable native OMP configuration from Command Center", () => checkOpenOmpConfig(chooseCenterCommand));

	async function checkBridgeStatus(activate: (label: string) => Promise<void>): Promise<void> {
		const file = vscode.Uri.file(path.join(fixture, "bridge-status-fixture.js"));
		fs.writeFileSync(file.fsPath, ["function inspectBridgeFixture() { return 1; }", ""].join("\n"));
		const diagnostic = new vscode.Diagnostic(new vscode.Range(0, 0, 0, 8), "Bridge status fixture problem", vscode.DiagnosticSeverity.Warning);
		const diagnostics = vscode.languages.createDiagnosticCollection("native-bridge-status");
		try {
			diagnostics.set(file, [diagnostic]);
			await vscode.window.showTextDocument(file, { preview: false });
			await activate("VS Code Bridge: Show Status");
			const report = await waitFor("bridge self-test report includes the active file's real diagnostic", () => {
				const editor = vscode.window.activeTextEditor;
				const text = editor?.document.getText();
				return text?.startsWith("# omp ↔ VS Code bridge") && text.includes("### ✓ diagnostics") && text.includes(diagnostic.message) ? text : undefined;
			});
			assert.ok(report.includes(path.basename(file.fsPath)));
			await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
		} finally {
			diagnostics.dispose();
		}
	}

	it("opens Bridge status and runs diagnostics against the active file from the Command Palette", () => checkBridgeStatus(clickPaletteCommand));
	it("opens Bridge status and runs diagnostics against the active file from the Command Center", () => checkBridgeStatus(chooseCenterCommand));

	async function checkExecutablePicker(activate: (label: string) => Promise<void>): Promise<void> {
		const config = vscode.workspace.getConfiguration("ompPilot");
		const original = config.inspect<string>("path")?.globalValue;
		assert.ok(original);
		const name = "omp-native-picker-fixture";
		const executable = path.join(env("HOME"), name);
		fs.copyFileSync(original, executable, fs.constants.COPYFILE_EXCL);
		try {
			await activate("Set omp Executable Path…");
			await workbench.pick(name);
			await waitFor("launcher syncs the selected executable path", () => readLauncherSettings().ompPath === executable);
			await workbench.waitForNotification(`Using omp 19.0.0 at ${executable}.`);
		} finally {
			await config.update("path", original, global);
			fs.rmSync(executable);
		}
	}

	it("uses the OMP executable selected from the Command Palette file picker", () => checkExecutablePicker(clickPaletteCommand));
	it("uses the OMP executable selected from the Command Center file picker", () => checkExecutablePicker(chooseCenterCommand));

	for (const [placement, activate] of [["Command Palette", clickPaletteCommand], ["Command Center", chooseCenterCommand]] as const) {
		it(`hands the Open Documentation destination to the Linux desktop opener from the ${placement}`, async function () {
			if (process.platform !== "linux") this.skip();
			const report = env("OMP_E2E_OPEN_EXTERNAL_LOG");
			fs.rmSync(report, { force: true });
			await activate("Open Documentation");
			await workbench.confirm("Open", "Do you want Code to open the external website?", "https://omp.sh/");
			const call = await waitFor("the isolated opener receives the documentation URL", () =>
				fs.existsSync(report) ? fs.readFileSync(report, "utf8") : undefined, 5_000);
			assert.deepEqual(JSON.parse(call), ["https://omp.sh/"]);
		});
	}

	async function checkKeyboardShortcuts(activate: (label: string) => Promise<void>): Promise<void> {
		const desktop = await DevTools.connect();
		try {
			await activate("Keyboard Shortcuts");
			let state: { filter?: string[]; rows?: string } | undefined;
			await waitFor("keybindings filtered to Pilot commands", async () => {
				const found = await desktop.request<{ result?: { value?: typeof state } }>("Runtime.evaluate", {
					expression: `({
						filter: [...document.querySelectorAll('.keybindings-editor input')].filter(el => el.checkVisibility()).map(el => el.value),
						rows: document.querySelector('.keybindings-table-container')?.textContent
					})`,
					returnByValue: true,
				});
				state = found.result?.value;
				return state?.filter?.includes("ompPilot.") === true && /OMP Pilot|ompPilot\./.test(state.rows ?? "");
			}, 5_000).catch((error: unknown) => {
				throw new Error(`${String(error)}; rendered Keybindings: ${JSON.stringify(state)}`, { cause: error });
			});
		} finally {
			desktop.close();
			await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
		}
	}

	it("opens Keyboard Shortcuts filtered to OMP Pilot commands from the Command Palette", () => checkKeyboardShortcuts(clickPaletteCommand));
	it("opens Keyboard Shortcuts filtered to OMP Pilot commands from the Command Center", () => checkKeyboardShortcuts(chooseCenterCommand));

	it("adds subtasks, sets fresh context, and completes a queued task from the Tasks tree", async () => {
		const id = await addSession(subject);
		const taskTitle = "Check native menu task";
		await vscode.commands.executeCommand("ompPilot.tasks.focus");
		await workbench.useNativeControl(taskLabels, subject, "hover");
		await workbench.useNativeControl(`${treeRows("Tasks")}:hover .action-label`, "Add Task…");
		await workbench.quickInput("New task", { text: `${taskTitle} :: first check; second check` });
		await waitFor("pending task saved in the selected session", () => readQueue(id)?.tasks.some(task => task.title === taskTitle && task.status === "pending"));
		assert.deepEqual(readQueue(id)?.tasks[0]?.subtasks.map(subtask => [subtask.title, subtask.done]), [["first check", false], ["second check", false]]);

		await workbench.expandNativeTreeRow(taskLabels, subject);
		await workbench.waitForNativeControl(taskLabels, taskTitle);
		const tasksTree = '.customview-tree [role="tree"][aria-label="Tasks"]';
		await workbench.waitForNativeListSettled(tasksTree);
		await workbench.useNativeControl(taskLabels, taskTitle, "right");
		await workbench.chooseNativeMenu("Task Options…");
		await workbench.pick("Fresh context: OFF");
		await waitFor("fresh context applied to the pending task", () => readQueue(id)?.tasks.some(task => task.title === taskTitle && task.options?.freshContext === true));
		await workbench.waitForNativeListSettled(tasksTree);
		await workbench.useNativeControl(taskLabels, taskTitle, "right");
		await workbench.chooseNativeMenu("Mark Done");
		const done = await waitFor("task and subtasks completed", () => {
			const task = readQueue(id)?.tasks.find(item => item.title === taskTitle);
			return task?.status === "done" ? task : undefined;
		});
		assert.deepEqual(done.subtasks.map(subtask => [subtask.title, subtask.done]), [["first check", true], ["second check", true]]);
		assert.equal(done.options?.freshContext, true, "completing a task should retain its execution options");
		assert.equal(readMeta(id)?.status, "stopped", "editing the queue should not start its session");
	});

	it("sets the queue concurrency limit and pauses or resumes scheduling from Tasks overflow", async () => {
		await addSession(subject);
		const original = readScheduler();
		const limit = original.maxConcurrent === 3 ? 4 : 3;
		writeScheduler({ ...original, paused: false });
		try {
			await vscode.commands.executeCommand("ompPilot.tasks.focus");
			await workbench.waitForNativeControl(taskLabels, subject);
			const overflow = '.pane-header [aria-label="Tasks actions"] .codicon-toolbar-more';
			async function schedulerMenu(label: string): Promise<void> {
				await workbench.waitForNativeListSettled('.pane-header:has([aria-label="Tasks actions"])');
				await workbench.useNativeControl(overflow);
				await workbench.chooseNativeMenu(label);
			}
			await schedulerMenu("Set Max Concurrent Queued Tasks…");
			await workbench.quickInput("Concurrently running queued tasks", { text: String(limit) });
			await waitFor("concurrency limit persisted", () => readScheduler().maxConcurrent === limit);
			await clickPaletteCommand("Increase Concurrent Queued Tasks");
			await waitFor("increase persists one additional slot", () => readScheduler().maxConcurrent === limit + 1);
			await clickPaletteCommand("Decrease Concurrent Queued Tasks");
			await waitFor("decrease removes only one slot", () => readScheduler().maxConcurrent === limit);

			await schedulerMenu("Pause / Resume Queued Tasks");
			await workbench.waitForNotification("No new queued task will start (running ones finish). Run the command again to resume.");
			assert.equal(readScheduler().paused, true);

			await schedulerMenu("Pause / Resume Queued Tasks");
			await workbench.waitForNotification("Queued tasks may start again.");
			assert.notEqual(readScheduler().paused, true);
			assert.equal(readScheduler().maxConcurrent, limit);
		} finally {
			writeScheduler(original);
		}
	});

	for (const [placement, activate] of [["Command Palette", clickPaletteCommand], ["Command Center", chooseCenterCommand]] as const) {
		it(`persists scheduler capacity and pause controls from the ${placement}`, async () => {
			const original = readScheduler();
			const limit = original.maxConcurrent === 3 ? 4 : 3;
			writeScheduler({ ...original, paused: false });
			try {
				await activate("Set Max Concurrent Queued Tasks…");
				await workbench.quickInput("Concurrently running queued tasks", { text: String(limit) });
				await waitFor("concurrency limit persisted", () => readScheduler().maxConcurrent === limit);
				await activate("Increase Concurrent Queued Tasks");
				await waitFor("increase persists one additional slot", () => readScheduler().maxConcurrent === limit + 1);
				await activate("Decrease Concurrent Queued Tasks");
				await waitFor("decrease removes only one slot", () => readScheduler().maxConcurrent === limit);
				await activate("Pause / Resume Queued Tasks");
				await waitFor("scheduler pause persisted", () => readScheduler().paused === true);
				await activate("Pause / Resume Queued Tasks");
				await waitFor("scheduler resumes without changing capacity", () => !readScheduler().paused && readScheduler().maxConcurrent === limit);
			} finally {
				writeScheduler(original);
			}
		});
	}

	async function addLiveDraftSession(): Promise<{ id: string; transcript: string }> {
		// Keep the detached survival-test host running, but do not let an unrelated
		// editor chat compete with the fixture when the stopped reader is last used.
		const otherChats = vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab =>
			tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith("ompPilot.chat"));
		if (otherChats.length) assert.ok(await vscode.window.tabGroups.close(otherChats));
		await joinEditorGroups();
		await vscode.commands.executeCommand("workbench.view.explorer");
		const token = "A live draft target must not submit or rewrite this transcript.";
		const live = await addTranscript(token);
		await vscode.commands.executeCommand("ompPilot.resumeSession", live.id);
		await waitFor("live draft target idle with acknowledged permissions", () => {
			const meta = readMeta(live.id);
			return meta?.status === "idle" && meta.permissionState?.status === "ready" && pidAlive(meta.ompPid);
		});
		await vscode.commands.executeCommand("ompPilot.openInEditor", live.id);
		await waitFor("the live draft target is the active editor tab", () => subjectTabs().some(tab => tab.isActive));
		await workbench.waitForRestoredAssistant(token);
		await workbench.waitForRootActivity("ready");
		// Establish last use on the stable composer, not a header menu that a snapshot can replace.
		await workbench.activateChatControl("vscode-textarea.input", "Message omp");
		await workbench.waitForComposerFocus();
		await workbench.waitForDraft("");
		return live;
	}

	async function checkSelectionDraft(activate: (label: string) => Promise<void>): Promise<void> {
		const { transcript } = await addLiveDraftSession();
		const originalTranscript = fs.readFileSync(transcript, "utf8");
		const name = "selection.txt";
		const lines = ["first selected line", "last selected line", "not selected"];
		const file = path.join(fixture, name);
		fs.writeFileSync(file, [...lines, ""].join("\n"));
		const editor = await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: false });
		editor.selection = new vscode.Selection(0, 0, 2, 0);
		assert.equal(vscode.window.activeTextEditor?.document.uri.fsPath, file, "selection command must target the intended editor");
		assert.deepEqual(vscode.window.activeTextEditor?.selection, new vscode.Selection(0, 0, 2, 0));
		await activate("Ask omp about Selection…");

		const relative = path.relative(workspace, file);
		const draft = [`${relative}:1-2`, "```plaintext", ...lines.slice(0, 2), "```", ""].join("\n");
		await workbench.waitForDraft(draft);
		await workbench.placeDraftCaretAtEnd(draft);

		const stopped = await addSession(comparison);
		const reader = await Workbench.connect(comparison);
		try {
			await vscode.commands.executeCommand("ompPilot.openInEditor", stopped);
			await reader.waitForDraft("");
			await reader.activateChatControl(".session-menu:not([open]) > summary", "Session actions");
			await reader.waitForWebview("the stopped reader opened Session actions", `
				return doc.hasFocus() && !!doc.querySelector('.session-menu[open] [role="menu"]')?.checkVisibility();
			`, true);
			await reader.dismissNativeOverlay();
			await vscode.window.showTextDocument(editor.document);
			await workbench.pressPilotShortcut("o");
			await reader.waitForWebview("Focus Chat can still return to the stopped reader", "return doc.hasFocus();", true);
			const selection = new vscode.Range(2, 0, 2, lines[2].length);
			await vscode.window.showTextDocument(editor.document, { selection });
			assert.equal(vscode.window.activeTextEditor?.document.uri.fsPath, file, "selection command must target the intended editor");
			assert.ok(vscode.window.activeTextEditor?.selection.isEqual(selection));
			await activate("Send Selection to omp");
			await workbench.waitForDraft(`${draft}${[`${relative}:3`, "```plaintext", lines[2], "```", ""].join("\n")}`);
			await vscode.commands.executeCommand("ompPilot.openInEditor", stopped);
			await reader.waitForDraft("");
			assert.equal(fs.readFileSync(transcript, "utf8"), originalTranscript, "the selection must remain an unsent draft");
		} finally {
			reader.close();
			const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab => tab.label === comparison && tab.input instanceof vscode.TabInputWebview);
			if (tabs.length) await vscode.window.tabGroups.close(tabs);
		}
	}

	it("drafts the selected editor text and its exact line range from the editor context menu", () => checkSelectionDraft(async label => {
		await vscode.commands.executeCommand("editor.action.showContextMenu");
		await workbench.chooseNativeMenu(label);
	}));

	for (const [placement, activate] of [["Command Palette", clickPaletteCommand], ["Command Center", chooseCenterCommand]] as const) {
		it(`drafts the selected editor text and its exact line range from the ${placement}`, () => checkSelectionDraft(activate));
		it(`adds the active editor file as a chat reference from the ${placement}`, async () => {
			await addLiveDraftSession();
			const file = path.join(fixture, "picker-reference.txt");
			fs.writeFileSync(file, ["picker reference", ""].join("\n"));
			await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: false, selection: new vscode.Range(0, 0, 0, 0) });
			assert.equal(vscode.window.activeTextEditor?.document.uri.fsPath, file, "Add to omp Chat must target the intended active editor");
			await activate("Add to omp Chat");
			const relative = path.relative(workspace, file);
			await workbench.waitForDraft(`@${relative} `);
			await workbench.waitForMentionPills(relative);
		});
	}

	it("returns to the same chat draft through the focus shortcut, Command Palette, and Command Center", async () => {
		await addLiveDraftSession();
		const file = vscode.Uri.file(path.join(fixture, "shortcut-target.txt"));
		const sourceLine = "editor-shortcut-target";
		fs.writeFileSync(file.fsPath, [sourceLine, ""].join("\n"));
		await workbench.focusSourceEditor(file, sourceLine);
		await workbench.pressPilotShortcut("k");
		const draft = `@${path.relative(workspace, file.fsPath)} `;
		await workbench.waitForDraft(draft);

		for (const [source, activate] of [
			["the focus shortcut", () => workbench.pressPilotShortcut("o")],
			["the Command Palette", () => workbench.choosePilotCommand("Focus Chat", "palette")],
			["the Command Center", () => workbench.choosePilotCommand("Focus Chat", "center-shortcut")],
		] as const) {
			// Restoring the tab's last focused element must not satisfy the composer assertion.
			await workbench.waitForWebview(`leave focus on the transcript before ${source}`, `
				const transcript = doc.querySelector('.transcript');
				transcript.focus();
				return doc.hasFocus() && doc.activeElement === transcript;
			`, true);
			await workbench.focusSourceEditor(file, sourceLine);
			await activate();
			await waitFor(`Focus Chat from ${source} reveals the existing tab`, () => subjectTabs().some(tab => tab.isActive));
			await workbench.waitForComposerFocus(`Focus Chat from ${source}`);
			await workbench.waitForDraft(draft);
		}
		assert.equal(subjectTabs().length, 1);
	});

	it("adds distinct chat references from the editor tab, Explorer, and editor context menus", async () => {
		await addLiveDraftSession();
		const name = "menu-target.txt";
		const file = path.join(fixture, name);
		fs.writeFileSync(file, ["menu target", ""].join("\n"));
		await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: false });
		const other = path.join(fixture, "not-the-menu-target.txt");
		const editorLine = "distinct-reference-target";
		fs.writeFileSync(other, [editorLine, ""].join("\n"));
		await vscode.window.showTextDocument(vscode.Uri.file(other), { preview: false });
		await workbench.useNativeControl(`.tabs-container .tab[data-resource-name=${JSON.stringify(name)}]`, undefined, "right");
		await workbench.chooseNativeMenu("Add to omp Chat");
		const relative = path.relative(workspace, file);
		const draft = `@${relative} `;
		await workbench.waitForDraft(draft);
		await workbench.waitForMentionPills(relative);

		await explorerFolderMenu("Add to omp Chat");
		const folder = `${path.basename(fixture)}/`;
		await workbench.waitForDraft(`${draft}@${folder} `);
		await workbench.waitForMentionPills(relative, folder);
		const editor = await workbench.focusSourceEditor(vscode.Uri.file(other), editorLine);
		const editorLines = ".part.editor .monaco-editor .view-line";
		await waitFor("the reference target has an empty caret", () =>
			vscode.window.activeTextEditor === editor && editor.selection.isEmpty);
		await workbench.useNativeControl(editorLines, editorLine, "right");
		await workbench.chooseNativeMenu("Add to omp Chat");
		const otherRelative = path.relative(workspace, other);
		const allReferences = `${draft}@${folder} @${otherRelative} `;
		await workbench.waitForDraft(allReferences);
		await workbench.waitForMentionPills(relative, folder, otherRelative);

		await workbench.placeDraftCaretAtEnd(allReferences);
		await workbench.useNativeControl(`.tabs-container .tab[data-resource-name=${JSON.stringify(name)}]`, undefined, "right");
		await workbench.chooseNativeMenu("Add to omp Chat");
		await workbench.waitForDraft(`${allReferences}@${relative} `);
		await workbench.waitForMentionPills(relative, folder, otherRelative);
	});
});
