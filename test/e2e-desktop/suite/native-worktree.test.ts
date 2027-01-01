// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { gitOk, readWorktreeInfo } from "../../../src/ext/worktree-git";
import { type SessionMeta, sessionDir } from "../../../src/shared/protocol";
import { recordedRestorePlatformSupported } from "../../../src/shared/review-platform";
import { DevTools } from "./history-probe";
import { HostClient, env, fixtureChatTabs, pidAlive, readMeta, runCleanups, sessionIds, waitFor } from "./util";
import { Workbench } from "./workbench";

const workspace = env("OMP_E2E_WORKSPACE");
const sessionTree = '.customview-tree [role="tree"][aria-label="Sessions"]';
const sessionRows = `${sessionTree} [role="treeitem"]`;
const sessionLabels = `${sessionRows} .monaco-icon-name-container`;
const rowIcons = { project: "repo", idle: "pass-filled", stopped: "circle-outline" };
type WorktreeState = "idle" | "stopped";
const title = "Native worktree menu fixture";
const projectSession = "Native worktree main checkout fixture";
const projectBase = "native-worktree-base";
const pilotBranch = "omp/native-worktree-menu-fixture";
const parallelReply = "parallel-worktree-fixture";
const parallelTask = `echo ${parallelReply}`;
const newWorktreeAction = "New Session in Git Worktree…";
const bestOfNAction = "Best-of-N: Same Task in Parallel Worktrees…";
const linkedBranch = "native-worktree-change";
const trackedFile = "worktree-example.txt";
const targetNotes = "main-checkout-notes.txt";
const baseText = ["original contents", ""].join("\n");
const changedText = ["changes from the worktree", ""].join("\n");
const removeTitle = `Remove "${title}" and its worktree?`;
const mergeDialogButtons = ".monaco-dialog-box .monaco-button";
const mergeTitle = `Merge ${linkedBranch} into main?`;
const commitAndMergeTitle = `${linkedBranch} has uncommitted changes in its worktree.`;

function isFixtureTitle(label: string): boolean {
	return label === title || label.startsWith(`${parallelTask} #`);
}

function fixtureTabs(root: string): vscode.Tab[] {
	return vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab => {
		const input = tab.input;
		return (input instanceof vscode.TabInputWebview && isFixtureTitle(tab.label))
			|| (input instanceof vscode.TabInputTextDiff && input.modified.fsPath.startsWith(`${root}${path.sep}`));
	});
}

describe("OMP Pilot — Native worktree menus", () => {
	const settings = [["groupBy", "project"], ["sessionScope", "workspace"], ["panelLocation", "active"]] as const;
	const originalSettings = new Map<string, unknown>();
	const global = vscode.ConfigurationTarget.Global;
	let workbench: Workbench;
	let nativeCase: Workbench | undefined;
	let fixture = "";
	let repo: string;
	let previousSessions: Set<string>;
	let previousTabs: Set<vscode.Tab>;
	let previousWorkspaceCheckouts: Set<string> | undefined;
	let stoppedFixtures: string[];

	async function addStoppedSession(label: string, cwd: string): Promise<string> {
		const id = randomUUID();
		const dir = sessionDir(id);
		const now = Date.now();
		const meta: SessionMeta = {
			id, title: label, cwd, status: "stopped", pid: 0, socket: path.join(dir, "s.sock"), createdAt: now, updatedAt: now, changedFiles: 0,
		};
		stoppedFixtures.push(id);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(meta));
		await vscode.commands.executeCommand("ompPilot.refresh");
		return id;
	}

	async function hoverSessionRow(state: "project" | WorktreeState): Promise<string> {
		await vscode.commands.executeCommand("ompPilot.sessions.focus");
		const project = path.basename(repo);
		const row = state === "project" ? project : title;
		// Successive fixtures reuse the session title, but not the project row.
		if (state === "project") await workbench.waitForNativeControl(sessionLabels, project);
		else await workbench.waitForNativeChild(sessionLabels, project, title);
		await workbench.movePointerOffTree();
		await workbench.waitForNativeListSettled(sessionTree);
		// After cancelling force removal the host has stopped, but the tree may still show its idle row.
		// Require the intended state both when hovering the label and when using the row's actions.
		const rows = `${sessionRows}:has(.custom-view-tree-node-item-icon.codicon-${rowIcons[state]})`;
		await workbench.useNativeControl(`${rows} .monaco-icon-name-container`, row, "hover");
		const hoveredRow = `${rows}:hover`;
		await workbench.waitForNativeControl(`${hoveredRow} .monaco-icon-name-container`, row);
		return hoveredRow;
	}

	async function rowMenu(state: "project" | WorktreeState, action: string): Promise<void> {
		const hoveredRow = await hoverSessionRow(state);
		if (state === "idle") {
			// The idle icon can precede the prompt result. Only the refreshed row shows the reply in its tooltip.
			await workbench.waitForNativeControl(".monaco-hover [data-code]", title);
		}
		await workbench.useNativeControl(`${hoveredRow} .custom-view-tree-node-item-icon`, undefined, "right");
		await workbench.chooseNativeMenu(action);
	}

	async function chooseLaunchPlacement(placement: "Command Palette" | "Command Center", action: string): Promise<void> {
		await workbench.choosePilotCommand(action, placement === "Command Palette" ? "palette" : "center-shortcut");
	}

	async function projectMenu(action: string): Promise<string> {
		const mainSession = await addStoppedSession(projectSession, repo);
		await rowMenu("project", action);
		return mainSession;
	}

	// The launcher creates the session directory before the host publishes its first metadata.
	function launchedSessionIds(): string[] {
		return sessionIds().filter(id => !previousSessions.has(id) && !stoppedFixtures.includes(id));
	}

	function launchedSessions(): SessionMeta[] {
		return launchedSessionIds().map(readMeta).filter((meta): meta is SessionMeta => !!meta);
	}

	function launchedSession(): SessionMeta | undefined {
		return launchedSessions().find(meta => meta.title === title);
	}

	async function finishNewWorktree(base: string): Promise<SessionMeta> {
		const step = (n: number) => `New session in a git worktree (${n}/${recordedRestorePlatformSupported ? 4 : 3})`;
		await workbench.quickInput(step(1), { text: title });
		await workbench.pickByPlaceholder("Base branch (Enter = current); or type any branch, tag or commit", base);
		await workbench.quickInput(step(3), { key: "Enter", focusedItem: "Start working on it" });
		if (recordedRestorePlatformSupported) await workbench.quickInput(step(4), { key: "Enter", focusedItem: "Review only" });
		return waitFor("fake OMP to finish the worktree session’s initial prompt", () => {
			const current = launchedSession();
			return current?.status === "idle" && current.lastText === title && current.ompPid && current.ompSessionFile ? current : undefined;
		});
	}

	async function createFromProjectMenu(base: string) {
		const mainSession = await projectMenu(newWorktreeAction);
		const meta = await finishNewWorktree(base);
		await vscode.commands.executeCommand("ompPilot.refresh");
		return { meta, mainSession };
	}

	async function commitInSourceControl(checkout: string, baseCommit: string): Promise<void> {
		const message = "Change the worktree through VS Code Source Control";
		await gitOk(checkout, ["add", "--", trackedFile]);
		await vscode.commands.executeCommand("git.openRepository", checkout);
		try {
			await vscode.commands.executeCommand("workbench.view.scm");
			await workbench.commitInSourceControl(path.basename(checkout), message);
			await waitFor("Source Control commits the staged worktree file", async () => await gitOk(checkout, ["rev-parse", "HEAD"]) !== baseCommit);
			assert.equal(await gitOk(checkout, ["log", "-1", "--format=%s"]), message);
			assert.equal(await gitOk(checkout, ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"]), trackedFile);
			assert.equal(await gitOk(repo, ["rev-parse", "HEAD"]), baseCommit);
		} finally {
			await vscode.commands.executeCommand("git.close", vscode.Uri.file(checkout));
		}
	}

	async function addChangedWorktree(commit: "git" | "source control" | "uncommitted" = "git") {
		const checkout = path.join(fixture, "linked-checkout");
		const baseCommit = await gitOk(repo, ["rev-parse", "HEAD"]);
		await gitOk(repo, ["worktree", "add", "--quiet", "-b", linkedBranch, checkout]);
		fs.writeFileSync(path.join(checkout, trackedFile), changedText);
		if (commit === "source control") await commitInSourceControl(checkout, baseCommit);
		else if (commit === "git") await gitOk(checkout, ["commit", "--quiet", "-am", "Change the worktree fixture"]);
		const branchCommit = await gitOk(checkout, ["rev-parse", "HEAD"]);
		const id = await addStoppedSession(title, checkout);
		return { id, checkout, baseCommit, branchCommit };
	}

	async function registeredWorktrees(root: string) {
		const worktrees = await gitOk(root, ["worktree", "list", "--porcelain", "-z"]);
		return worktrees.split("\0\0").filter(Boolean).map(entry => {
			const [checkout, head, ref] = entry.split("\0");
			return {
				cwd: checkout.slice("worktree ".length),
				commit: head?.slice("HEAD ".length),
				branch: ref?.startsWith("branch refs/heads/") ? ref.slice("branch refs/heads/".length) : undefined,
			};
		});
	}

	async function registeredWorktree(branch: string): Promise<boolean> {
		return (await registeredWorktrees(repo)).some(checkout => checkout.branch === branch);
	}

	async function advanceProjectMain(): Promise<string> {
		await gitOk(repo, ["branch", projectBase]);
		fs.writeFileSync(path.join(repo, trackedFile), changedText);
		await gitOk(repo, ["commit", "--quiet", "-am", "Advance main beyond the chosen base"]);
		return gitOk(repo, ["rev-parse", "HEAD"]);
	}

	async function assertCreatedCheckout(meta: SessionMeta, root: string, branch: string, base: string, baseCommit: string) {
		const info = readWorktreeInfo(meta.id);
		assert.ok(info, `worktree metadata for ${meta.title}`);
		assert.equal(fs.realpathSync(info.mainRoot), fs.realpathSync(root), "the action must target the intended repository");
		assert.equal(info.worktree, meta.cwd);
		assert.equal(info.branch, branch);
		assert.equal(info.base, base);
		assert.equal(info.baseCommit, baseCommit);
		assert.notEqual(fs.realpathSync(meta.cwd), fs.realpathSync(root));
		assert.equal(await gitOk(meta.cwd, ["branch", "--show-current"]), branch);
		assert.equal(await gitOk(meta.cwd, ["rev-parse", "HEAD"]), baseCommit);
		const registered = await registeredWorktrees(root);
		assert.ok(registered.some(checkout => checkout.branch === branch && checkout.commit === baseCommit
			&& fs.realpathSync(checkout.cwd) === fs.realpathSync(meta.cwd)), `${meta.cwd} must be registered as ${branch} in ${root}`);
		return info;
	}

	async function assertRemoved(meta: SessionMeta): Promise<void> {
		await waitFor("selected session record and linked checkout removed", () => !fs.existsSync(sessionDir(meta.id)) && !fs.existsSync(meta.cwd));
		assert.equal(await registeredWorktree(pilotBranch), false, "Git must no longer list the removed worktree");
		assert.equal(pidAlive(meta.pid), false, "the session host must exit");
		assert.equal(pidAlive(meta.ompPid), false, "fake OMP must exit");
		await workbench.waitForNativeControl(sessionLabels, title, false);
	}

	before(async () => {
		const configuration = vscode.workspace.getConfiguration("ompPilot");
		for (const [key, value] of settings) {
			originalSettings.set(key, configuration.inspect(key)?.globalValue);
			await configuration.update(key, value, global);
		}
	});

	after(async () => {
		const configuration = vscode.workspace.getConfiguration("ompPilot");
		for (const [key, value] of originalSettings) await configuration.update(key, value, global);
	});

	beforeEach(async () => {
		previousWorkspaceCheckouts = undefined;
		previousSessions = new Set(sessionIds());
		previousTabs = new Set(vscode.window.tabGroups.all.flatMap(group => group.tabs));
		stoppedFixtures = [];
		fixture = fs.mkdtempSync(path.join(workspace, "native-worktree-"));
		fixture = fs.realpathSync(fixture);
		repo = path.join(fixture, `${path.basename(fixture)}-repo`);
		fs.mkdirSync(repo);
		await gitOk(repo, ["init", "--quiet", "--initial-branch=main"]);
		await gitOk(repo, ["config", "user.name", "OMP Desktop E2E"]);
		await gitOk(repo, ["config", "user.email", "e2e@localhost"]);
		await gitOk(repo, ["config", "commit.gpgsign", "false"]);
		fs.writeFileSync(path.join(repo, trackedFile), baseText);
		fs.writeFileSync(path.join(repo, targetNotes), ["main checkout notes", ""].join("\n"));
		await gitOk(repo, ["add", "--", trackedFile, targetNotes]);
		await gitOk(repo, ["commit", "--quiet", "-m", "Initial worktree fixture"]);
		previousWorkspaceCheckouts = new Set((await registeredWorktrees(workspace)).map(checkout => checkout.cwd));
		nativeCase = workbench = await Workbench.connect();
		await workbench.beginNativeCase();
	});

	async function cleanupFixtures(): Promise<void> {
		const titles = new Set<string>();
		let stopped = false;
		try {
			await runCleanups(launchedSessionIds().map(id => async () => {
				// A failed launch can be mid-startup: the host publishes metadata before listening.
				const { meta, client } = await waitFor(`worktree fixture ${id} stopped or accepting commands`, async () => {
					const meta = readMeta(id);
					if (!meta) return;
					const client = meta.status === "stopped" ? undefined : (await HostClient.connect(meta.socket, "e2e-native-worktree-cleanup")).client;
					return { meta, client };
				});
				titles.add(meta.title);
				if (client) {
					try {
						client.send({ t: "stop" });
					} finally {
						client.close();
					}
				}
				await waitFor("fixture session host and fake OMP stopped", () => readMeta(meta.id)?.status === "stopped" && !pidAlive(meta.pid) && !pidAlive(meta.ompPid));
				fs.rmSync(sessionDir(meta.id), { recursive: true, force: true });
			}));
			// Never remove checkouts or the project repository beneath a host that failed to exit.
			stopped = true;
			if (previousWorkspaceCheckouts) {
				const fixtureBranch = /^omp\/(?:native-worktree-menu-fixture(?:-\d+)?|echo-parallel-worktree-fixture-[1-4](?:-\d+)?)$/;
				for (const { cwd, branch } of await registeredWorktrees(workspace)) {
					if (!branch || !fixtureBranch.test(branch) || previousWorkspaceCheckouts.has(cwd)) continue;
					await gitOk(workspace, ["worktree", "remove", cwd]);
					await gitOk(workspace, ["branch", "-d", branch]);
				}
			}
		} finally {
			try {
				const tabs = new Set([...fixtureTabs(fixture), ...fixtureChatTabs(previousTabs, titles)]);
				if (tabs.size) await vscode.window.tabGroups.close([...tabs]);
			} finally {
				for (const id of stoppedFixtures) fs.rmSync(sessionDir(id), { recursive: true, force: true });
				if (stopped) fs.rmSync(fixture, { recursive: true, force: true });
				await vscode.commands.executeCommand("ompPilot.refresh");
			}
		}
	}

	afterEach(async function () {
		try {
			await nativeCase?.finishNativeCase(this.currentTest?.state === "failed");
		} finally {
			try {
				if (fixture) await cleanupFixtures();
			} finally {
				fixture = "";
				nativeCase?.close();
				nativeCase = undefined;
			}
		}
	});

	for (const placement of ["Sessions toolbar", "Command Palette", "Command Center"] as const) {
		it(`creates a linked checkout and starts the task from the ${placement}`, async () => {
			const base = await gitOk(workspace, ["branch", "--show-current"]);
			const baseCommit = await gitOk(workspace, ["rev-parse", "HEAD"]);
			if (placement === "Sessions toolbar") await workbench.chooseViewAction("Sessions", newWorktreeAction);
			else await chooseLaunchPlacement(placement, newWorktreeAction);
			const meta = await finishNewWorktree(base);
			await assertCreatedCheckout(meta, workspace, pilotBranch, base, baseCommit);
			assert.equal(await gitOk(workspace, ["rev-parse", "HEAD"]), baseCommit);
			await waitFor("created worktree chat in an editor tab", () => fixtureTabs(fixture).some(tab => tab.isActive && tab.input instanceof vscode.TabInputWebview));
			assert.deepEqual(launchedSessionIds(), [meta.id], "only the intended worktree session should launch");
		});
	}

	it("starts one task in a sidebar worktree chat from the project menu’s selected base", async () => {
		const baseCommit = await gitOk(repo, ["rev-parse", "HEAD"]);
		const mainCommit = await advanceProjectMain();

		const configuration = vscode.workspace.getConfiguration("ompPilot");
		const target = vscode.ConfigurationTarget.Workspace;
		const original = configuration.inspect<string>("chatLocation")?.workspaceValue;
		const mainSession = await projectMenu(newWorktreeAction);
		await configuration.update("chatLocation", "sidebar", target);
		try {
			const meta = await finishNewWorktree(projectBase);
			await assertCreatedCheckout(meta, repo, pilotBranch, projectBase, baseCommit);
			assert.equal(await gitOk(repo, ["rev-parse", "HEAD"]), mainCommit);
			assert.equal(fs.readFileSync(path.join(meta.cwd, trackedFile), "utf8"), baseText);
			assert.ok(meta.ompSessionFile);
			const turns = fs.readFileSync(meta.ompSessionFile, "utf8").split("\n").filter(line => line.includes('"role":"user"'));
			assert.equal(turns.length, 1, "Start working on it must submit exactly one first prompt");
			assert.ok(turns.some(line => line.includes(title)));
			const chat = await Workbench.connect(title);
			try {
				await workbench.withRoomForSidebarView("Chat", async () => {
					await chat.waitForRootActivity("ready");
					await workbench.waitForNativeControl('.part.sidebar .pane-header[aria-expanded="true"] h3.title + .description', title);
					assert.equal(fixtureTabs(fixture).length, 0, "the ready sidebar worktree chat must not also open an editor tab");
					await chat.chooseChatSessionAction("Close session");
				});
			} finally {
				chat.close();
			}
			assert.equal(readMeta(mainSession)?.status, "stopped");
			await workbench.waitForNativeControl(sessionLabels, title);
			assert.deepEqual(launchedSessionIds(), [meta.id], "only the intended worktree session should launch");
		} finally {
			await configuration.update("chatLocation", original, target);
		}
	});

	for (const [command, label, bestOf] of [
		["ompPilot.newWorktreeSession", "New Session in Git Worktree", false],
		["ompPilot.bestOfN", "Best-of-N", true],
	] as const) {
		it(`refuses a publishing first prompt in ${label} before creating a worktree`, async () => {
			const task = "/share:worktree-fixture";
			const checkouts = await registeredWorktrees(repo);
			const sessions = sessionIds().sort();
			const log = env("FAKE_OMP_LOG");
			const start = fs.existsSync(log) ? fs.statSync(log).size : 0;
			await workbench.prepareNotification();
			const completion = vscode.commands.executeCommand(command, repo);
			if (bestOf) {
				await workbench.quickInput("Best-of-N in git worktrees (1/4)", { text: task });
			} else {
				const step = (n: number) => `New session in a git worktree (${n}/${recordedRestorePlatformSupported ? 4 : 3})`;
				await workbench.quickInput(step(1), { text: task });
				await workbench.pickByPlaceholder("Base branch (Enter = current); or type any branch, tag or commit", "main");
				await workbench.quickInput(step(3), { key: "Enter", focusedItem: "Start working on it" });
			}
			await workbench.waitForNotification("Worktree tasks cannot publish a conversation.", "contains");
			await completion;
			assert.deepEqual(await registeredWorktrees(repo), checkouts);
			assert.deepEqual(sessionIds().sort(), sessions);
			const recorded = fs.existsSync(log) ? fs.readFileSync(log).subarray(start).toString("utf8") : "";
			assert.ok(!recorded.includes(task), "fake OMP must not receive the publishing task");
		});
	}

	for (const placement of ["Sessions toolbar", "project row", "inline project row action", "Command Palette", "Command Center"] as const) {
		const fromProject = placement === "project row" || placement === "inline project row action";
		it(`runs the same task in two distinct checkouts through Best-of-N from the ${placement}`, async () => {
			const root = fromProject ? repo : workspace;
			const base = fromProject ? projectBase : await gitOk(root, ["branch", "--show-current"]);
			const baseCommit = await gitOk(root, ["rev-parse", "HEAD"]);
			const mainCommit = fromProject ? await advanceProjectMain() : baseCommit;
			if (placement === "inline project row action") {
				await addStoppedSession(projectSession, repo);
				const projectRow = await hoverSessionRow("project");
				await workbench.useNativeControl(`${projectRow} .action-label`, bestOfNAction);
			} else if (placement === "project row") await projectMenu(bestOfNAction);
			else if (placement === "Sessions toolbar") await workbench.chooseViewAction("Sessions", bestOfNAction, "pointer");
			else await chooseLaunchPlacement(placement, bestOfNAction);
			const step = (n: number) => `Best-of-N in git worktrees (${n}/4)`;
			await workbench.quickInput(step(1), { text: parallelTask });
			await workbench.quickInput(step(2), { key: "Enter" });
			await workbench.pickByPlaceholder("How many parallel runs?", "2 runs");
			await workbench.pickByPlaceholder("Base branch (Enter = current); or type any branch, tag or commit", base);
			const sessions = await waitFor("both Best-of-N worktrees completed the same prompt", () => {
				const sessions = launchedSessions();
				return sessions.length === 2 && sessions.every(meta => meta.status === "idle" && meta.lastText === parallelReply && meta.ompSessionFile) ? sessions : undefined;
			}, 15_000);
			sessions.sort((a, b) => a.title.localeCompare(b.title));
			assert.deepEqual(sessions.map(meta => meta.title), [`${parallelTask} #1`, `${parallelTask} #2`]);
			assert.notEqual(sessions[0].cwd, sessions[1].cwd);
			assert.notEqual(sessions[0].ompSessionFile, sessions[1].ompSessionFile);
			const info = await Promise.all(sessions.map((meta, index) => assertCreatedCheckout(
				meta, root, `omp/echo-parallel-worktree-fixture-${index + 1}`, base, baseCommit,
			)));
			assert.ok(info[0].batch, "the parallel runs must be recorded as a batch");
			assert.equal(info[0].batch, info[1].batch);
			for (const meta of sessions) assert.ok(meta.ompSessionFile && fs.existsSync(meta.ompSessionFile), `recorded transcript for ${meta.title}`);
			assert.equal(await gitOk(root, ["rev-parse", "HEAD"]), mainCommit);
			assert.deepEqual(new Set(launchedSessionIds()), new Set(sessions.map(meta => meta.id)), "only the intended parallel sessions should launch");
		});
	}

	type WorktreeAction = (state: WorktreeState, label: string, picker: string) => Promise<void>;

	async function checkDiff(activate: WorktreeAction, commitFromSourceControl: boolean): Promise<void> {
		const { checkout } = await addChangedWorktree(commitFromSourceControl ? "source control" : "git");
		await activate("stopped", "Compare Worktree Branch with Base", "Compare which worktree session with its base?");
		await workbench.pickByPlaceholder("Open which diff?", trackedFile);

		const tab = await waitFor("active text diff for the selected worktree file", () => {
			const active = vscode.window.tabGroups.activeTabGroup.activeTab;
			return active?.input instanceof vscode.TabInputTextDiff && active.input.modified.fsPath === path.join(checkout, trackedFile) ? active : undefined;
		});
		assert.ok(tab.input instanceof vscode.TabInputTextDiff);
		const original = await vscode.workspace.openTextDocument(tab.input.original);
		const modified = await vscode.workspace.openTextDocument(tab.input.modified);
		assert.equal(original.getText(), baseText);
		assert.equal(modified.getText(), changedText);
	}

	async function checkOpenFolder(activate: WorktreeAction): Promise<void> {
		const { checkout } = await addChangedWorktree();
		const devTools = await DevTools.connect();
		let opened: { targetId: string }[] = [];
		try {
			const initial = await devTools.request<{ targetInfos: { targetId: string }[] }>("Target.getTargets");
			const existing = new Set(initial.targetInfos.map(target => target.targetId));
			await activate("stopped", "Open Worktree in New Window", "Open which session's worktree?");
			await waitFor("second VS Code window for the selected worktree", async () => {
				const { targetInfos } = await devTools.request<{ targetInfos: { targetId: string; type: string; url: string; title: string }[] }>("Target.getTargets");
				opened = targetInfos.filter(target => !existing.has(target.targetId) && target.type === "page" &&
					target.url.startsWith("vscode-file://") && target.title.includes(path.basename(checkout)))
					.map(target => ({ targetId: target.targetId }));
				return opened.length > 0;
			}, 10_000);
			assert.equal(opened.length, 1, `expected exactly one new worktree window; found ${opened.map(target => target.targetId).join(", ")}`);
			await workbench.waitForNativeControl(sessionLabels, title);
		} finally {
			try {
				await Promise.all(opened.map(target => devTools.request("Target.closeTarget", { targetId: target.targetId }).catch(() => undefined)));
				if (opened.length) await waitFor("worktree window closed without closing the test window", async () => {
					const { targetInfos } = await devTools.request<{ targetInfos: { targetId: string }[] }>("Target.getTargets");
					return opened.every(target => !targetInfos.some(info => info.targetId === target.targetId));
				}, 5_000);
			} finally {
				devTools.close();
			}
		}
	}

	async function checkMerge(activate: WorktreeAction): Promise<void> {
		const { checkout, baseCommit, branchCommit } = await addChangedWorktree();
		await activate("stopped", "Merge Worktree Branch into Main Checkout…", "Merge which worktree session's branch?");
		await workbench.confirm("Merge", mergeTitle);

		const parents = await waitFor("main checkout advances to a merge commit", async () =>
			await gitOk(repo, ["rev-parse", "HEAD"]) !== baseCommit && gitOk(repo, ["show", "-s", "--format=%P", "HEAD"]));
		assert.equal(parents, `${baseCommit} ${branchCommit}`);
		assert.equal(fs.readFileSync(path.join(repo, trackedFile), "utf8"), changedText);
		assert.equal(await gitOk(checkout, ["rev-parse", "HEAD"]), branchCommit);
		assert.equal(await registeredWorktree(linkedBranch), true);
		await workbench.waitForNativeControl(sessionLabels, title);
	}

	async function checkRemoveKeepingBranch(activate: WorktreeAction): Promise<void> {
		const { meta, mainSession } = await createFromProjectMenu("main");
		const originalCommit = await gitOk(repo, ["rev-parse", `refs/heads/${pilotBranch}`]);
		assert.ok(meta.ompSessionFile && fs.existsSync(meta.ompSessionFile));
		assert.ok(pidAlive(meta.pid) && pidAlive(meta.ompPid), "the host and fake OMP must be running before removal");

		await activate("idle", "Remove Worktree and Session…", "Remove which worktree session?");
		await workbench.confirm("Remove", removeTitle);

		await assertRemoved(meta);
		assert.equal(await gitOk(repo, ["rev-parse", `refs/heads/${pilotBranch}`]), originalCommit);
		assert.ok(fs.existsSync(meta.ompSessionFile));
		assert.equal(readMeta(mainSession)?.cwd, repo);
		await workbench.waitForNativeControl(sessionLabels, projectSession);
	}

	for (const placement of ["Sessions row menu", "Command Palette", "Command Center"] as const) {
		async function activate(state: WorktreeState, label: string, picker: string): Promise<void> {
			if (placement === "Sessions row menu") await rowMenu(state, label);
			else {
				await chooseLaunchPlacement(placement, label);
				await workbench.pickByPlaceholder(picker, title);
			}
		}

		const commitFromSourceControl = placement === "Sessions row menu";
		it(`opens the selected worktree file’s diff from the ${placement}${commitFromSourceControl ? " after committing in Source Control" : ""}`, () => checkDiff(activate, commitFromSourceControl));
		it(`opens the selected worktree in a second VS Code window from the ${placement}`, () => checkOpenFolder(activate));
		it(`merges the selected worktree branch from the ${placement}`, () => checkMerge(activate));
		it(`removes the running worktree session from the ${placement} but keeps its branch and transcript`, () => checkRemoveKeepingBranch(activate));
	}

	for (const [change, mutate] of [
		["the target branch switches at the same tip", () => gitOk(repo, ["switch", "--quiet", "--create", "other-target"])],
		["the target detaches at the same tip", () => gitOk(repo, ["switch", "--quiet", "--detach"])],
		// Unrelated unstaged changes would not normally stop Git from merging.
		["the target gains unrelated dirt", () => fs.writeFileSync(path.join(repo, targetNotes), ["uncommitted notes", ""].join("\n"))],
		["the target gains an untracked file", () => fs.writeFileSync(path.join(repo, "untracked-notes.txt"), ["untracked notes", ""].join("\n"))],
		["the target tip advances", () => gitOk(repo, ["commit", "--quiet", "--allow-empty", "-m", "Advance the target"])],
		["the source revision advances", (checkout: string) => gitOk(checkout, ["commit", "--quiet", "--allow-empty", "-m", "Advance the source"])],
		["the source checkout is replaced at the same path and revision", async (checkout: string) => {
			const registered = await registeredWorktrees(repo);
			await gitOk(repo, ["worktree", "remove", checkout]);
			await gitOk(repo, ["worktree", "add", "--quiet", checkout, linkedBranch]);
			assert.deepEqual(await registeredWorktrees(repo), registered, "the replacement must keep the same path, branch and revision");
		}],
	] as const) {
		it(`refuses a stale merge when ${change}`, async () => {
			const { id, checkout } = await addChangedWorktree();
			await workbench.prepareNotification();
			const completion = vscode.commands.executeCommand("ompPilot.worktree.merge", id);
			await workbench.waitForNativeControl(mergeDialogButtons, "Merge");
			await mutate(checkout);
			const checkouts = await registeredWorktrees(repo);
			const targetDiff = await gitOk(repo, ["diff", "HEAD"]);
			const targetStatus = await gitOk(repo, ["status", "--porcelain"]);
			await workbench.confirm("Merge", mergeTitle);
			await completion;

			assert.deepEqual(await registeredWorktrees(repo), checkouts, "both checkouts must keep their post-change branch and tip");
			assert.equal(await gitOk(repo, ["diff", "HEAD"]), targetDiff, "the merge must not touch the target's working changes");
			assert.equal(await gitOk(repo, ["status", "--porcelain"]), targetStatus, "the merge must not remove untracked files or stage local changes");
			assert.equal(fs.readFileSync(path.join(repo, trackedFile), "utf8"), baseText);
			await workbench.waitForNotification("Review the merge again.", "contains");
		});
	}

	it("refuses to commit when the target detaches during Commit and Merge", async () => {
		const { id, checkout, baseCommit } = await addChangedWorktree("uncommitted");
		await workbench.prepareNotification();
		const completion = vscode.commands.executeCommand("ompPilot.worktree.merge", id);
		await workbench.waitForNativeControl(mergeDialogButtons, "Commit and Merge");
		await gitOk(repo, ["switch", "--quiet", "--detach"]);
		await workbench.confirm("Commit and Merge", commitAndMergeTitle);
		await workbench.waitForNotification("Review the merge again.", "contains");
		await completion;

		assert.equal(await gitOk(checkout, ["rev-parse", "HEAD"]), baseCommit);
		assert.equal(await gitOk(checkout, ["diff", "--name-only"]), trackedFile, "the source change must remain unstaged");
		assert.equal(fs.readFileSync(path.join(checkout, trackedFile), "utf8"), changedText);
	});

	it("merges the revision committed by Commit and Merge after final confirmation", async () => {
		const { id, checkout, baseCommit } = await addChangedWorktree("uncommitted");
		const completion = vscode.commands.executeCommand("ompPilot.worktree.merge", id);
		await workbench.confirm("Commit and Merge", commitAndMergeTitle);
		await workbench.waitForNativeControl(mergeDialogButtons, "Merge");
		const reviewedSource = await gitOk(checkout, ["rev-parse", "HEAD"]);
		assert.notEqual(reviewedSource, baseCommit);
		await workbench.confirm("Merge", mergeTitle);
		await completion;

		assert.equal(await gitOk(repo, ["show", "-s", "--format=%P", "HEAD"]), `${baseCommit} ${reviewedSource}`);
		assert.equal(fs.readFileSync(path.join(repo, trackedFile), "utf8"), changedText);
	});

	it("preserves merge conflict handling and lets the user abort", async () => {
		const { id } = await addChangedWorktree();
		const targetText = ["conflicting changes from main", ""].join("\n");
		fs.writeFileSync(path.join(repo, trackedFile), targetText);
		await gitOk(repo, ["commit", "--quiet", "-am", "Change the same file on main"]);
		const targetCommit = await gitOk(repo, ["rev-parse", "HEAD"]);
		await workbench.prepareNotification();
		const completion = vscode.commands.executeCommand("ompPilot.worktree.merge", id);
		await workbench.confirm("Merge", mergeTitle);
		const conflict = `Merging ${linkedBranch} into main stopped with conflicts in 1 file: ${trackedFile}. Resolve them in Source Control and commit, or abort the merge.`;
		await workbench.waitForNotification(conflict);
		assert.equal(await gitOk(repo, ["diff", "--name-only", "--diff-filter=U"]), trackedFile);
		await workbench.activateNotificationAction(conflict, "Abort Merge");
		await completion;

		assert.equal(await gitOk(repo, ["rev-parse", "HEAD"]), targetCommit);
		assert.equal(await gitOk(repo, ["status", "--porcelain"]), "");
		assert.equal(fs.readFileSync(path.join(repo, trackedFile), "utf8"), targetText);
	});

	for (const location of ["Pilot record", "checkout", "checkout dependency"] as const) it(`Remove Worktree and Session keeps the checkout and branch when a transcript is in the ${location}`, async () => {
		const { id, checkout, branchCommit: initialCommit } = await addChangedWorktree();
		const dir = location === "Pilot record" ? sessionDir(id) : location === "checkout" ? checkout : path.join(checkout, "node_modules", "local-tool");
		fs.mkdirSync(dir, { recursive: true });
		const transcript = path.join(dir, "worktree-history.jsonl");
		const saved = [JSON.stringify({ type: "session", version: 3, id: randomUUID(), cwd: checkout, timestamp: new Date().toISOString() }), ""].join("\n");
		fs.writeFileSync(transcript, saved);
		if (location !== "Pilot record") {
			// A clean checkout must still be protected; Git's dirty-worktree check cannot mask the bug.
			await gitOk(checkout, ["add", "--force", "--", path.relative(checkout, transcript)]);
			await gitOk(checkout, ["commit", "--quiet", "-m", "Add the checked-in transcript fixture"]);
		}
		const branchCommit = location === "Pilot record" ? initialCommit : await gitOk(checkout, ["rev-parse", "HEAD"]);
		await gitOk(repo, ["merge", "--ff-only", linkedBranch]);

		await workbench.prepareNotification();
		await rowMenu("stopped", "Remove Worktree and Session…");
		await workbench.confirm("Remove and Delete Branch", removeTitle);
		await workbench.confirm("Delete Branch", `Also delete branch ${linkedBranch}?`);
		await workbench.waitForNotification(transcript, "contains");

		assert.equal(readMeta(id)?.cwd, checkout);
		assert.equal(fs.readFileSync(transcript, "utf8"), saved);
		assert.equal(fs.readFileSync(path.join(checkout, trackedFile), "utf8"), changedText);
		assert.equal(await registeredWorktree(linkedBranch), true);
		assert.equal(await gitOk(repo, ["rev-parse", `refs/heads/${linkedBranch}`]), branchCommit);
	});

	it("preserves uncommitted work unless force removal is confirmed", async () => {
		const { meta } = await createFromProjectMenu("main");
		const file = path.join(meta.cwd, trackedFile);
		const mainCommit = await gitOk(repo, ["rev-parse", "HEAD"]);
		const forceWarning = "Force removal deletes its uncommitted and untracked changes.";
		const requestRemoval = async (state: WorktreeState) => {
			await rowMenu(state, "Remove Worktree and Session…");
			await workbench.confirm("Remove", removeTitle);
		};
		fs.writeFileSync(file, changedText);

		await requestRemoval("idle");
		await workbench.confirm("Cancel", forceWarning);
		await workbench.waitForNativeControl(".monaco-dialog-box .monaco-button", "Force Remove", false);
		assert.equal(fs.readFileSync(file, "utf8"), changedText);
		assert.equal(await registeredWorktree(pilotBranch), true);
		assert.equal(readMeta(meta.id)?.status, "stopped");

		await requestRemoval("stopped");
		await workbench.confirm("Force Remove", forceWarning);

		await assertRemoved(meta);
		assert.equal(await gitOk(repo, ["rev-parse", `refs/heads/${pilotBranch}`]), mainCommit);
	});

	it("deletes the worktree branch only after a separate confirmation", async () => {
		const { meta } = await createFromProjectMenu("main");
		const deletionTitle = `Also delete branch ${pilotBranch}?`;
		const mainCommit = await gitOk(repo, ["rev-parse", "HEAD"]);
		const requestRemoval = async () => {
			await rowMenu("idle", "Remove Worktree and Session…");
			await workbench.confirm("Remove and Delete Branch", removeTitle);
		};

		await requestRemoval();
		await workbench.confirm("Cancel", deletionTitle);
		await workbench.waitForNativeControl(".monaco-dialog-box .monaco-button", "Delete Branch", false);
		assert.equal(await gitOk(repo, ["rev-parse", `refs/heads/${pilotBranch}`]), mainCommit);
		assert.equal(await registeredWorktree(pilotBranch), true);
		assert.equal(await gitOk(meta.cwd, ["rev-parse", "HEAD"]), mainCommit, "canceling must leave the actual checkout in place");
		assert.equal(readMeta(meta.id)?.cwd, meta.cwd);

		await requestRemoval();
		await workbench.confirm("Delete Branch", deletionTitle);

		await assertRemoved(meta);
		assert.equal(await gitOk(repo, ["for-each-ref", "--format=%(refname)", `refs/heads/${pilotBranch}`]), "");
		assert.equal(await gitOk(repo, ["rev-parse", "HEAD"]), mainCommit);
	});
});
