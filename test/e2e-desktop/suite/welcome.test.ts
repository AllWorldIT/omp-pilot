// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { sessionDir } from "../../../src/shared/protocol";
import { env, hostPids, pidAlive, readMeta, runCleanups, sessionIds, stopFixtureSession, waitFor } from "./util";
import { Workbench } from "./workbench";

const workspace = env("OMP_E2E_WORKSPACE");
const welcomeLinks = ".welcome-view a";

describe("OMP Pilot — Empty views", () => {
	it("launches and resumes from Welcome links, and explains empty session and queue choices", async function () {
		this.timeout(75_000);
		const workbench = await Workbench.connect();
		const previous = new Set(sessionIds());
		const tabs = new Set(vscode.window.tabGroups.all.flatMap(group => group.tabs));
		const config = vscode.workspace.getConfiguration("ompPilot");
		const global = vscode.ConfigurationTarget.Global;
		const originalArgs = config.inspect<string[]>("extraArgs")?.globalValue;
		const args = config.get<string[]>("extraArgs", []);
		const workspaceSettings = vscode.ConfigurationTarget.Workspace;
		const originalLocation = config.inspect<string>("chatLocation")?.workspaceValue;
		const directory = fs.mkdtempSync(path.join(env("HOME"), "welcome-transcripts-"));
		async function removeCreatedSessions(): Promise<void> {
			const ids = sessionIds().filter(id => !previous.has(id));
			await runCleanups([
				() => vscode.window.tabGroups.close(vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab => !tabs.has(tab))),
				...ids.map(id => async () => {
					const initial = readMeta(id);
					await stopFixtureSession(id);
					await waitFor("Welcome session processes exited", () =>
						hostPids(id).length === 0 && !pidAlive(initial?.pid) && !pidAlive(initial?.ompPid) && !pidAlive(readMeta(id)?.ompPid));
					fs.rmSync(sessionDir(id), { recursive: true, force: true });
				}),
				() => vscode.commands.executeCommand("ompPilot.refresh"),
			]);
		}
		try {
			const title = "Welcome transcript fixture";
			const prompt = "Read a saved turn.";
			const response = "Restored from the Welcome transcript fixture.";
			const transcriptId = randomUUID();
			const timestamp = new Date().toISOString();
			const file = path.join(directory, `${transcriptId}.jsonl`);
			const transcript = [
				{ type: "session", version: 3, id: transcriptId, timestamp, cwd: workspace, title },
				{
					type: "message", id: "00000001", parentId: null, timestamp,
					message: { role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() },
				},
				{
					type: "message", id: "00000002", parentId: "00000001", timestamp,
					message: {
						role: "assistant", content: [{ type: "text", text: response }], api: "fake", provider: "fake", model: "fake-model",
						usage: { input: 3, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 7, cost: { total: 0.01 } },
						stopReason: "stop", timestamp: Date.now(),
					},
				},
			];
			fs.writeFileSync(file, [...transcript.map(line => JSON.stringify(line)), ""].join("\n"));
			await config.update("extraArgs", [...args, "--session-dir", directory], global);

			// Check the initial placeholder before any session has been bound to Sidebar Chat.
			if (process.env.OMP_E2E_SUITE === "default") {
				assert.equal(previous.size, 0, "first-use Chat coverage requires an empty Pilot profile");
				const empty = "No Pilot sessions yet. Choose New session to start one.";
				const toast = ".notification-toast-container .notification-list-item-message";
				await config.update("chatLocation", "editor", workspaceSettings);
				await vscode.commands.executeCommand("ompPilot.chatView.focus");
				await workbench.withRoomForSidebarView("Chat", async () => {
					await workbench.prepareNotification();
					await workbench.activateWebviewLink("a", "Choose a session…");
					await workbench.waitForToast(empty);
					await workbench.prepareNotification();
					await workbench.waitForNativeControl(toast, empty, false);
					await workbench.activateWebviewLink("a", "New session");
				});
				const live = await waitFor("Chat welcome link starts a live session", () => {
					const id = sessionIds().find(id => !previous.has(id));
					const meta = id ? readMeta(id) : undefined;
					return meta?.status === "idle" && meta.ompSessionFile ? meta : undefined;
				});
				const editorTabs = await waitFor("editor chat opened from the welcome link", () => {
					const opened = vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab => !tabs.has(tab) && tab.input instanceof vscode.TabInputWebview);
					return opened.length ? opened : undefined;
				});
				await vscode.window.tabGroups.close(editorTabs);
				const source = await vscode.window.showTextDocument(vscode.Uri.file(path.join(workspace, "existing.txt")));
				const line = source.document.lineAt(0);
				source.selection = new vscode.Selection(line.range.start, line.range.end);
				await config.update("chatLocation", "sidebar", workspaceSettings);
				await workbench.pressPilotShortcut("k");
				await workbench.withRoomForSidebarView("Chat", async () => {
					const draft = ["existing.txt:1", `\`\`\`${source.document.languageId}`, line.text, "```", ""].join("\n");
					await workbench.waitForDraft(draft);
					assert.ok(live.ompSessionFile);
					assert.ok(!fs.readFileSync(live.ompSessionFile, "utf8").includes("existing.txt:1"), "Send Selection must not submit the draft");
					assert.ok(!vscode.window.tabGroups.all.flatMap(group => group.tabs).some(tab => !tabs.has(tab) && tab.input instanceof vscode.TabInputWebview),
						"sidebar draft insertion must not reopen an editor chat");
					await workbench.chooseChatSessionAction("Close session");
					await workbench.prepareNotification();
					await workbench.activateWebviewLink("a", "Choose a session…");
					const picker = '.quick-input-widget:has(input[placeholder$="Open which session in the side bar?"])';
					await workbench.waitForNativeControl(`${picker} .quick-input-list .label-name`, live.title);
					await workbench.dismissNativeOverlay();
					await workbench.waitForNativeControl(`${picker} input`, "", false);
					await workbench.waitForNativeControl(toast, empty, false);
				});
				await removeCreatedSessions();
				await config.update("chatLocation", "editor", workspaceSettings);
			}

			await vscode.commands.executeCommand("ompPilot.tasks.focus");
			await workbench.prepareNotification();
			await workbench.useNativeControl(welcomeLinks, "Add task");
			await workbench.waitForNotification("Start an omp session first, then add tasks to its queue.");
			assert.deepEqual(new Set(sessionIds()), previous);

			await vscode.commands.executeCommand("ompPilot.sessions.focus");
			await workbench.useNativeControl(welcomeLinks, "Resume an omp transcript");
			await workbench.pickByPlaceholder("Resume an omp transcript in the background", title);
			await waitFor("Welcome link launched the selected transcript", () => sessionIds().filter(id => !previous.has(id)).some(id => {
				const meta = readMeta(id);
				return meta?.status === "idle" && meta.ompSessionFile === file;
			}));
			await workbench.waitForRestoredAssistant(response);
			await workbench.waitForFirstPromptWithoutBanner(prompt);
			await removeCreatedSessions();

			await vscode.commands.executeCommand("ompPilot.sessions.focus");
			await workbench.useNativeControl(welcomeLinks, "Start omp session");
			await waitFor("Welcome link starts a fresh OMP session in the workspace", () => sessionIds().filter(id => !previous.has(id)).some(id => {
				const meta = readMeta(id);
				return meta?.status === "idle" && meta.cwd === workspace && meta.ompSessionFile !== file && pidAlive(meta.ompPid);
			}));
			await workbench.waitForRootActivity("ready");
			await workbench.waitForEmptyChatBanner();
		} finally {
			await runCleanups([
				() => workbench.close(),
				async () => {
					await removeCreatedSessions();
					fs.rmSync(directory, { recursive: true, force: true });
				},
				() => config.update("chatLocation", originalLocation, workspaceSettings),
				() => config.update("extraArgs", originalArgs, global),
			]);
		}
	});
});
