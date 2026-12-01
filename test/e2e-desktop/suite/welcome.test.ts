// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { sessionDir } from "../../../src/shared/protocol";
import { env, pidAlive, readMeta, sessionIds, waitFor } from "./util";
import { Workbench } from "./workbench";

const workspace = env("OMP_E2E_WORKSPACE");
const welcomeLinks = ".welcome-view a";

describe("OMP Pilot — Empty views", () => {
	it("launches, resumes, and explains the queue prerequisite through the Welcome links", async () => {
		const workbench = await Workbench.connect();
		const previous = new Set(sessionIds());
		const tabs = new Set(vscode.window.tabGroups.all.flatMap(group => group.tabs));
		const config = vscode.workspace.getConfiguration("ompPilot");
		const global = vscode.ConfigurationTarget.Global;
		const originalArgs = config.inspect<string[]>("extraArgs")?.globalValue;
		const args = config.get<string[]>("extraArgs", []);
		const directory = fs.mkdtempSync(path.join(env("HOME"), "welcome-transcripts-"));
		async function removeCreatedSessions(): Promise<void> {
			const ids = sessionIds().filter(id => !previous.has(id));
			for (const id of ids) {
				const meta = readMeta(id);
				if (meta && meta.status !== "stopped") {
					await vscode.commands.executeCommand("ompPilot.stopSession", id);
					await waitFor("Welcome session processes exited", () => !pidAlive(meta.pid) && !pidAlive(meta.ompPid));
				}
			}
			await vscode.window.tabGroups.close(vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab => !tabs.has(tab)));
			for (const id of ids) fs.rmSync(sessionDir(id), { recursive: true, force: true });
			await vscode.commands.executeCommand("ompPilot.refresh");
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

			await vscode.commands.executeCommand("ompPilot.tasks.focus");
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
			workbench.close();
			try {
				await removeCreatedSessions();
			} finally {
				await config.update("extraArgs", originalArgs, global);
				fs.rmSync(directory, { recursive: true, force: true });
			}
		}
	});
});
