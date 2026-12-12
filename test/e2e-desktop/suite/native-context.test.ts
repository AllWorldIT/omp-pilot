// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { sendToHost } from "../../../src/shared/launch";
import { type OmpFrame, sessionDir } from "../../../src/shared/protocol";
import { DevTools } from "./history-probe";
import { HostClient, env, fixtureChatTabs, hostPids, joinEditorGroups, readMeta, runCleanups, sessionIds, waitFor } from "./util";
import { Workbench } from "./workbench";

const workspace = env("OMP_E2E_WORKSPACE");
const fixtureName = "native-context.txt";
const fixture = vscode.Uri.file(path.join(workspace, fixtureName));
const fixtureLines = ["first fixture line", "broken setting", "deprecated setting", ""];
const chatTitle = "Native context fixture";
const terminalScreen = ".integrated-terminal .xterm-screen";
const fixFailure = "Fix Failed Command with omp";
const fixHint = "omp: fix failed command?";
const statusBarItem = ".statusbar .statusbar-item a";
const fixWorkspace = "Fix Workspace Errors with omp";
const sendSelection = "Send Terminal Selection to omp";

function userPrompt(frame: OmpFrame): string | undefined {
	const message = frame.message;
	if (frame.type !== "message_end" || !message || typeof message !== "object" || !("role" in message) || message.role !== "user" || !("content" in message) || !Array.isArray(message.content)) return;
	return message.content.flatMap((part: unknown) => {
		if (part && typeof part === "object" && "type" in part && part.type === "text" && "text" in part && typeof part.text === "string") return [part.text];
		return [];
	}).join("");
}

function openTabs(): vscode.Tab[] {
	return vscode.window.tabGroups.all.flatMap(group => group.tabs);
}

function findFixtureSession(cwd: string, previous: ReadonlySet<string>): string | undefined {
	return sessionIds().find(id => !previous.has(id) && readMeta(id)?.cwd === cwd);
}

// Fixture stops must not open the user-facing Stop Session confirmation in the shared workbench.
async function stopFixtureSession(id: string, client?: HostClient): Promise<void> {
	if (client) {
		if (readMeta(id)?.status === "stopped") return;
		client.send({ t: "stop" });
	} else {
		// Setup may fail before the observer attaches or the host starts listening.
		await waitFor(`stop request to fixture session ${id}`, () => {
			const meta = readMeta(id);
			return meta && (meta.status === "stopped" || sendToHost(meta, { t: "stop" }));
		});
	}
	await waitFor(`fixture session ${id} to stop`, () => readMeta(id)?.status === "stopped");
}

async function runInShell(terminal: vscode.Terminal, command: string): Promise<vscode.TerminalShellExecutionEndEvent> {
	const integration = await waitFor("Bash terminal shell integration with a working directory", () => {
		const shell = terminal.shellIntegration;
		return shell?.cwd ? shell : undefined;
	}, 10_000);
	let event: vscode.TerminalShellExecutionEndEvent | undefined;
	let execution: vscode.TerminalShellExecution | undefined;
	const subscription = vscode.window.onDidEndTerminalShellExecution(candidate => {
		if (candidate.terminal === terminal && candidate.execution === execution) event = candidate;
	});
	try {
		execution = integration.executeCommand(command);
		return await waitFor(`shell execution to complete: ${command}`, () => event, 10_000);
	} finally {
		subscription.dispose();
	}
}

async function removeFixtureSession(id: string, previousTabs: ReadonlySet<vscode.Tab>, client?: HostClient, ...titles: (string | undefined)[]): Promise<void> {
	const title = readMeta(id)?.title;
	let exited = false;
	try {
		await stopFixtureSession(id, client);
		await waitFor(`fixture host ${id} to exit`, () => hostPids(id).length === 0);
		exited = true;
	} finally {
		client?.close();
		try {
			const tabs = fixtureChatTabs(previousTabs, new Set([title, readMeta(id)?.title, ...titles]));
			if (tabs.length) assert.ok(await vscode.window.tabGroups.close(tabs), `close fixture chat tabs for ${id}`);
		} finally {
			if (exited) {
				fs.rmSync(sessionDir(id), { recursive: true, force: true });
				await vscode.commands.executeCommand("ompPilot.refresh");
			}
		}
	}
}

function diagnosticsFixture(): vscode.DiagnosticCollection {
	const collection = vscode.languages.createDiagnosticCollection("native-context");
	const error = new vscode.Diagnostic(new vscode.Range(1, 0, 1, 6), "Invalid fixture setting", vscode.DiagnosticSeverity.Error);
	error.source = "fixture";
	error.code = "CTX01";
	const warning = new vscode.Diagnostic(new vscode.Range(2, 0, 2, 10), "Deprecated fixture setting", vscode.DiagnosticSeverity.Warning);
	warning.source = "fixture";
	collection.set(fixture, [error, warning]);
	return collection;
}

describe("Native context menus", function () {
	let workbench: Workbench;
	let client: HostClient;
	let session: string | undefined;
	let initialTitle: string | undefined;
	let previousSessions: Set<string> | undefined;
	let previousTabs: Set<vscode.Tab>;
	let fixtureCreated = false;
	let promptFrameStart: number;
	let clearDraftAfterCase = false;
	let cleanupCaseFixture: (() => Promise<void>) | undefined;

	before(async () => {
		fs.writeFileSync(fixture.fsPath, fixtureLines.join("\n"), { flag: "wx" });
		fixtureCreated = true;
		await joinEditorGroups();
		previousTabs = new Set(openTabs());
		const previous = previousSessions = new Set(sessionIds());
		await vscode.commands.executeCommand("ompPilot.newSession", workspace);
		session = await waitFor("native context session to start", () => findFixtureSession(workspace, previous));
		const id = session;
		const meta = await waitFor("native context session ready for prompts", () => {
			const current = readMeta(id);
			return current?.status === "idle" && current.permissionState?.status === "ready" ? current : undefined;
		});
		initialTitle = meta.title;
		({ client } = await HostClient.connect(meta.socket, "e2e-native-context"));
		client.send({ t: "rename", title: chatTitle });
		await client.next("native context session title", frame => frame.t === "meta" && frame.meta.title === chatTitle);
		await vscode.commands.executeCommand("ompPilot.openInEditor", id);
		workbench = await Workbench.connect(chatTitle);
		await workbench.waitForDraft("");
	});

	beforeEach(async () => {
		await workbench.beginNativeCase();
		promptFrameStart = client.received.length;
	});

	afterEach(async function () {
		if (!workbench || !session) return;
		const failed = this.currentTest?.state === "failed";
		const cleanup = cleanupCaseFixture;
		cleanupCaseFixture = undefined;
		const clearDraft = clearDraftAfterCase;
		clearDraftAfterCase = false;
		const id = session;
		try {
			await workbench.finishNativeCase(failed);
		} finally {
			try {
				await cleanup?.();
			} finally {
				try {
					const status = readMeta(id)?.status;
					if (failed && (status === "working" || status === "waiting")) {
						const request = randomUUID();
						client.send({ t: "rpc", cmd: { id: request, type: "abort" } });
						const response = await client.next("interrupt unfinished fixture prompt", frame => frame.t === "response" && frame.res.id === request);
						assert.ok(response.t === "response" && response.res.success, "fixture prompt should be interrupted");
					}
					await waitFor("native context fixture idle between cases", () => readMeta(id)?.status === "idle");
				} finally {
					if (clearDraft) {
						await vscode.commands.executeCommand("ompPilot.openInEditor", id);
						await workbench.clearDraft();
					}
				}
			}
		}
	});

	after(async () => {
		try {
			const id = session ?? (previousSessions && findFixtureSession(workspace, previousSessions));
			if (id) await removeFixtureSession(id, previousTabs, client, chatTitle, initialTitle);
		} finally {
			try {
				if (fixtureCreated) {
					try {
						const tabs = openTabs().filter(tab => tab.input instanceof vscode.TabInputText && tab.input.uri.fsPath === fixture.fsPath);
						if (tabs.length) assert.ok(await vscode.window.tabGroups.close(tabs), "close the fixture file tabs");
					} finally {
						fs.unlinkSync(fixture.fsPath);
					}
				}
			} finally {
				workbench?.close();
			}
		}
	});

	async function readPrompt(reader = client, source = "the native menu"): Promise<string> {
		const start = reader === client ? promptFrameStart : 0;
		const event = await reader.next(`new user prompt from ${source}`, frame => frame.t === "event" && userPrompt(frame.ev) !== undefined
			&& reader.received.includes(frame, start));
		assert.ok(event.t === "event");
		const text = userPrompt(event.ev);
		assert.ok(text);
		await reader.next("fake model to settle the menu prompt", frame => frame.t === "event" && frame.ev.type === "session_settled");
		return text;
	}
	it("manages context from the usage popup, session menu and slash command", async function () {
		this.timeout(75_000);
		clearDraftAfterCase = true;
		async function state(label: string): Promise<{ autoCompactionEnabled?: boolean }> {
			const request = `context-${label}-${Date.now()}`;
			client.send({ t: "rpc", cmd: { id: request, type: "get_state" } });
			const response = await client.next(`${label} backend state`, frame => frame.t === "response" && frame.res.id === request);
			assert.ok(response.t === "response" && response.res.success, `${label} should receive fixture OMP state`);
			return response.res.data as { autoCompactionEnabled?: boolean };
		}
		let stateSequence = 0;
		async function expectState(label: string, value: boolean): Promise<void> {
			await waitFor(`${label} is confirmed by fixture OMP`, async () => {
				const current = await state(`${label}-${++stateSequence}`);
				return current.autoCompactionEnabled === value ? current : undefined;
			});
		}
		async function compactAndVerify(placement: string, activate: () => Promise<void>): Promise<void> {
			await workbench.waitForWebview(`record prior compaction summaries before ${placement}`, `
				const transcript = doc.querySelector('.transcript');
				transcript.dataset.testContextRuleCount = String(transcript.querySelectorAll('.divider-context').length);
				return true;
			`);
			await activate();
			await workbench.waitForWebview(`${placement} adds a retained compaction summary`, `
				const transcript = doc.querySelector('.transcript');
				const rules = transcript.querySelectorAll('.divider-context');
				const previousCount = Number(transcript.dataset.testContextRuleCount);
				if (rules.length !== previousCount + 1 || transcript.querySelector('.compaction-active')) return false;
				if (doc.querySelector('.footer')?.textContent.includes('Context compacted')) return false;
				const rule = rules[rules.length - 1];
				if (!rule.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || rule.innerText !== 'Context compacted'
					|| rule.getAttribute('role') !== 'separator' || rule.getAttribute('aria-label') !== 'Context compacted') return false;
				const card = rule.nextElementSibling;
				const summary = card?.querySelector(':scope > summary');
				return card?.matches('details.note') && !card.open && summary?.checkVisibility()
					&& summary.textContent === 'Context compacted' && card.querySelector('.md')?.textContent.includes('Fake summary of');
			`);
		}
		async function activatePopup(selector: string, label: string): Promise<void> {
			await workbench.waitForWebview(`activate ${label} in usage details`, `
				const popup = doc.querySelector('#usage-details');
				const action = popup?.querySelector(${JSON.stringify(selector)});
				if (!popup?.checkVisibility() || popup.hidden || !action?.checkVisibility() || action.getAttribute('aria-disabled') === 'true') return false;
				const context = popup.querySelector('[data-usage-section="context"]');
				const metrics = context?.querySelector('dl');
				const actions = context?.querySelector('.usage-details-actions');
				if (!actions?.contains(action) || !metrics || !(metrics.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
				action.focus();
				if (doc.activeElement !== action) return false;
				action.click();
				return doc.activeElement === action;
			`);
		}
		assert.equal((await state("initial")).autoCompactionEnabled, true, "fixture OMP starts with auto-compaction enabled");
		await workbench.waitForWebview("focus Context before opening its usage popup", `
			const pill = doc.querySelector('.footer .context-pill');
			if (!pill?.checkVisibility()) return false;
			pill.focus();
			return doc.hasFocus() && doc.activeElement === pill;
		`);
		await workbench.pressActivationKey("Space");
		await workbench.waitForWebview("usage popup opens focused without a Close action", `
			const pill = doc.querySelector('.footer .context-pill');
			const popup = doc.querySelector('#usage-details');
			const content = popup?.querySelector('.usage-details-content');
			const context = popup?.querySelector('[data-usage-section="context"]');
			const actions = context?.querySelector('.usage-details-actions');
			const metrics = context?.querySelector('dl');
			return popup?.checkVisibility() && !popup.hidden && pill.getAttribute('aria-expanded') === 'true'
				&& !popup.querySelector('.usage-details-close') && doc.activeElement === content
				&& actions?.previousElementSibling?.contains(metrics)
				&& (actions.compareDocumentPosition(popup.querySelector('[data-usage-section="latest"]')) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
		`);
		const desktop = await DevTools.connect();
		try {
			for (const type of ["rawKeyDown", "keyUp"]) await desktop.request("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
		} finally { desktop.close(); }
		await workbench.waitForWebview("Escape closes the popup and restores trigger focus", `
			const popup = doc.querySelector('#usage-details');
			const pill = doc.querySelector('.footer .context-pill');
			return popup.hidden && pill.getAttribute('aria-expanded') === 'false' && doc.activeElement === pill;
		`);
		await workbench.waitForWebview("pointer activation toggles Context open and restores initial popup focus", `
			const pill = doc.querySelector('.footer .context-pill');
			const popup = doc.querySelector('#usage-details');
			pill.click();
			return !popup.hidden && pill.getAttribute('aria-expanded') === 'true'
				&& doc.activeElement === popup.querySelector('.usage-details-content');
		`);
		await workbench.waitForWebview("position usage content for scroll retention", `
			const content = doc.querySelector('.usage-details-content');
			const maxScroll = Math.max(0, content.scrollHeight - content.clientHeight);
			content.scrollTop = maxScroll;
			content.dataset.testScrollTop = String(content.scrollTop);
			return content.scrollTop === maxScroll;
		`);
		await activatePopup('[data-context-auto-compaction]', "Auto-compaction");
		await expectState("popup disables auto-compaction", false);
		await workbench.waitForWebview("confirmed popup state and focus survive the refresh", `
			const popup = doc.querySelector('#usage-details');
			const content = popup?.querySelector('.usage-details-content');
			const action = popup?.querySelector('[data-context-auto-compaction]');
			return !popup.hidden && doc.activeElement === action && action.getAttribute('aria-pressed') === 'false'
				&& action.textContent.includes('Off') && content.scrollTop === Number(content.dataset.testScrollTop);
		`);
		await workbench.chooseChatSessionAction("Auto-compaction: off");
		await expectState("session menu enables auto-compaction", true);
		await workbench.waitForWebview("popup reflects confirmed session-menu state after reopening", `
			const popup = doc.querySelector('#usage-details');
			if (popup.hidden) doc.querySelector('.footer .context-pill').click();
			const action = popup.querySelector('[data-context-auto-compaction]');
			return !popup.hidden && action.getAttribute('aria-pressed') === 'true' && action.textContent.includes('On');
		`);
		await compactAndVerify("session menu", () => workbench.chooseChatSessionAction("Compact context"));
		await workbench.waitForWebview("reopen Context popup for the second manual placement", `
			const popup = doc.querySelector('#usage-details');
			if (popup?.hidden) doc.querySelector('.footer .context-pill').click();
			return !popup.hidden;
		`);
		await compactAndVerify("usage popup", () => activatePopup('[data-context-compact]', "Compact now"));
		await compactAndVerify("slash command", () => workbench.sendComposerMessage("/compact"));
		await workbench.waitForDraft("");
		clearDraftAfterCase = false;
	});

	describe("Terminal", function () {
		let terminal: vscode.Terminal;
		const configuration = vscode.workspace.getConfiguration("terminal.integrated");
		let previousSettings: { rightClick: string | undefined; hideCondition: string | undefined } | undefined;

		before(async () => {
			previousSettings = {
				rightClick: configuration.inspect<string>("rightClickBehavior")?.globalValue,
				hideCondition: configuration.inspect<string>("tabs.hideCondition")?.globalValue,
			};
			await configuration.update("rightClickBehavior", "default", vscode.ConfigurationTarget.Global);
			await configuration.update("tabs.hideCondition", "never", vscode.ConfigurationTarget.Global);
		});

		after(async () => {
			if (!previousSettings) return;
			try {
				await configuration.update("rightClickBehavior", previousSettings.rightClick, vscode.ConfigurationTarget.Global);
			} finally {
				await configuration.update("tabs.hideCondition", previousSettings.hideCondition, vscode.ConfigurationTarget.Global);
			}
		});

		function openTerminal(name: string, cwd = workspace): vscode.Terminal {
			const target = vscode.window.createTerminal({ name, cwd, shellPath: "/bin/bash", location: vscode.TerminalLocation.Panel });
			target.show();
			return target;
		}

		async function focusTerminal(target: vscode.Terminal): Promise<void> {
			// Terminal.show() can take focus after activeTerminal changes and dismiss the next picker.
			if (vscode.window.activeTerminal !== target) {
				target.show(true);
				await waitFor(`active terminal: ${target.name}`, () => vscode.window.activeTerminal === target);
			}
			await vscode.commands.executeCommand("workbench.action.terminal.focus");
		}

		async function chooseTerminalFix(selector: string): Promise<void> {
			await workbench.useNativeControl(selector, undefined, "right");
			await workbench.chooseNativeMenu(fixFailure);
		}

		beforeEach(() => {
			const opened = openTerminal("Native shell context");
			terminal = opened;
			cleanupCaseFixture = async () => {
				opened.dispose();
				await waitFor("native context terminal to close", () => !vscode.window.terminals.includes(opened));
			};
		});

		it("does not offer a fix for a successful command", async () => {
			assert.equal((await runInShell(terminal, "true")).exitCode, 0);
			await workbench.useNativeControl(terminalScreen, undefined, "right");
			await workbench.assertNativeMenu(["Select All"], [fixFailure]);
			await workbench.dismissNativeOverlay();

			await workbench.prepareNotification();
			await vscode.commands.executeCommand("ompPilot.fixLastFailedCommand");
			await workbench.waitForNotification("No failed command recorded yet. omp watches commands that fail in a terminal inside a running session's folder (needs VS Code shell integration).");
		});

		it("leaves an empty draft and the clipboard untouched when no terminal text is selected", async () => {
			clearDraftAfterCase = true;
			await workbench.clearDraft();
			terminal.show();
			assert.equal((await runInShell(terminal, "true")).exitCode, 0);
			const originalClipboard = await vscode.env.clipboard.readText();
			const clipboardText = "clipboard text unrelated to the terminal";
			try {
				await vscode.env.clipboard.writeText(clipboardText);
				await workbench.prepareNotification();
				await workbench.useNativeControl(terminalScreen, undefined, "right");
				await workbench.waitForNativeControl(".integrated-terminal .xterm-selection div", "", false);
				await workbench.chooseNativeMenu(sendSelection);
				await workbench.waitForNotification("Select some terminal output first.");
				await workbench.waitForDraft("");
				assert.equal(await vscode.env.clipboard.readText(), clipboardText);
			} finally {
				await vscode.env.clipboard.writeText(originalClipboard);
			}
		});

		async function checkTerminalSelection(activate: () => Promise<void>): Promise<void> {
			clearDraftAfterCase = true;
			// Each placement appends to the same chat, so start with an empty composer.
			await workbench.clearDraft();
			terminal.show();
			// The output token is not present in the shell input, so finding it proves real output was selected.
			assert.equal((await runInShell(terminal, "printf '%s%s\\n' desktop-selected- terminal-output")).exitCode, 0);
			const originalClipboard = await vscode.env.clipboard.readText();
			try {
				await workbench.useNativeControl(terminalScreen, undefined, "right");
				await workbench.assertNativeMenu(["Select All"]);
				await workbench.chooseNativeMenu("Select All");

				await vscode.env.clipboard.writeText("");
				await vscode.commands.executeCommand("workbench.action.terminal.copySelection");
				const selected = await waitFor("terminal selection copied with the synthetic output", async () => {
					const copied = await vscode.env.clipboard.readText();
					return copied.split(/\r?\n/).includes("desktop-selected-terminal-output") ? copied : undefined;
				}, 3_000);
				const sentinel = "clipboard before sending terminal selection";
				await vscode.env.clipboard.writeText(sentinel);
				await vscode.commands.executeCommand("workbench.action.terminal.focus");
				// Select All works on the active terminal without entering shell input.
				await vscode.commands.executeCommand("workbench.action.terminal.selectAll");
				await workbench.waitForNativeControl(".integrated-terminal .xterm-selection div", "");
				await activate();
				await workbench.waitForDraft(["```text", selected.replace(/\r\n/g, "\n").replace(/\n$/, ""), "```", ""].join("\n"));
				assert.equal(await vscode.env.clipboard.readText(), sentinel);
			} finally {
				await vscode.env.clipboard.writeText(originalClipboard);
			}
		}

		it("sends the terminal selection from the context menu without replacing the clipboard", () => checkTerminalSelection(async () => {
			await workbench.useNativeControl(terminalScreen, undefined, "right");
			await workbench.chooseNativeMenu(sendSelection);
		}));

		for (const [source, route] of [["Command Palette", "palette"], ["Command Center", "center-from-palette"]] as const) {
			it(`sends the terminal selection from the ${source} without replacing the clipboard`, () => checkTerminalSelection(() => workbench.choosePilotCommand(sendSelection, route)));
		}

		it("sends the failed command, exit code and output from every Terminal fix entry point", async () => {
			const command = "printf '%s%s\\n' desktop-failure- output; (exit 23)";
			// The fixture terminal already has a tab but no recorded failure.
			const failedTerminal = openTerminal("Native failure evidence shell");
			try {
				assert.equal((await runInShell(failedTerminal, command)).exitCode, 23);
				const failedTab = `.integrated-terminal .monaco-list-row[aria-label$=${JSON.stringify(` ${failedTerminal.name}`)}] .terminal-tabs-entry`;
				const entryPoints = [
					["the status bar hint", undefined, async () => {
						await workbench.useNativeControl(statusBarItem, fixHint);
						await workbench.waitForNativeControl(statusBarItem, fixHint, false);
					}],
					["the terminal screen menu", failedTerminal, () => chooseTerminalFix(terminalScreen)],
					// Keep another terminal active so only the clicked tab identifies the failure.
					["the terminal tab menu", terminal, () => chooseTerminalFix(failedTab)],
					["the Command Palette", failedTerminal, () => workbench.choosePilotCommand(fixFailure, "palette")],
					["the Command Center", failedTerminal, () => workbench.choosePilotCommand(fixFailure, "center-from-palette")],
				] as const;
				for (const [source, active, activate] of entryPoints) {
					if (active) await focusTerminal(active);
					await activate();
					const prompt = await readPrompt(client, source);
					assert.match(prompt, /^This command failed with exit code 23 in the session folder:/);
					assert.ok(prompt.includes(["```sh", command, "```"].join("\n")), prompt);
					assert.ok(prompt.includes(["Output:", "```text", "desktop-failure-output", "```"].join("\n")), prompt);
				}
			} finally {
				failedTerminal.dispose();
				await waitFor("terminal with the captured failure to close", () => !vscode.window.terminals.includes(failedTerminal));
			}

			await focusTerminal(terminal);
			assert.equal((await runInShell(terminal, "true")).exitCode, 0);
			await workbench.useNativeControl(terminalScreen, undefined, "right");
			await workbench.assertNativeMenu(["Select All"], [fixFailure]);
			await workbench.dismissNativeOverlay();
		});

		it("sends a native terminal fix only to its captured live session", async () => {
			// The nested session wins capture by folder, but the parent chat can still be a routing fallback.
			const cwd = fs.mkdtempSync(path.join(workspace, "native-failed-command-"));
			const previous = new Set(sessionIds());
			const previousTabs = new Set(openTabs());
			let failedClient: HostClient | undefined;
			let failedTerminal: vscode.Terminal | undefined;
			const promptCount = (reader: HostClient) => reader.received.filter(frame => frame.t === "event" && userPrompt(frame.ev) !== undefined).length;
			async function chooseFix(target: vscode.Terminal): Promise<void> {
				await focusTerminal(target);
				await chooseTerminalFix(terminalScreen);
			}
			async function focusOtherChat(): Promise<void> {
				await vscode.commands.executeCommand("ompPilot.openInEditor", session);
				await workbench.waitForComposerFocus(chatTitle);
			}
			try {
				await vscode.commands.executeCommand("ompPilot.newSession", cwd);
				const id = await waitFor("failed-command session to start", () => findFixtureSession(cwd, previous));
				const meta = await waitFor("failed-command session ready for prompts", () => {
					const current = readMeta(id);
					return current?.status === "idle" && current.permissionState?.status === "ready" ? current : undefined;
				});
				({ client: failedClient } = await HostClient.connect(meta.socket, "e2e-native-failed-command"));
				const otherPrompts = promptCount(client);
				await vscode.commands.executeCommand("ompPilot.refresh");
				assert.equal((await runInShell(terminal, "true")).exitCode, 0);
				failedTerminal = openTerminal("Native failing shell", cwd);
				assert.equal((await runInShell(failedTerminal, "printf '%s%s\\n' captured-session- output; (exit 23)")).exitCode, 23);
				await workbench.waitForNativeControl(statusBarItem, fixHint);

				await focusOtherChat();
				await focusTerminal(terminal);
				await workbench.useNativeControl(statusBarItem, fixHint);
				assert.match(await readPrompt(failedClient), /captured-session-output/);
				assert.equal(promptCount(failedClient), 1);
				assert.equal(promptCount(client), otherPrompts);

				await workbench.prepareNotification();
				await focusOtherChat();
				// Use A's actual terminal screen; the selected chat and B's capture are unchanged.
				await chooseFix(terminal);
				await workbench.waitForNotification("No failed command was recorded for this terminal", "contains");
				assert.equal(promptCount(client), otherPrompts);
				assert.equal(promptCount(failedClient), 1);

				await focusOtherChat();
				await chooseFix(failedTerminal);
				const prompt = await readPrompt(failedClient);
				assert.match(prompt, /^This command failed with exit code 23 in the session folder:/);
				assert.ok(prompt.includes(["Output:", "```text", "captured-session-output", "```"].join("\n")), prompt);
				assert.equal(promptCount(failedClient), 2);
				assert.equal(promptCount(client), otherPrompts);

				await stopFixtureSession(id, failedClient);
				await vscode.commands.executeCommand("ompPilot.refresh");
				await workbench.prepareNotification();
				await focusOtherChat();
				await chooseFix(failedTerminal);
				await workbench.waitForNotification("the omp session recorded for this failed command is no longer running", "contains");
				assert.equal(promptCount(client), otherPrompts);
			} finally {
				try {
					const terminalToClose = failedTerminal;
					if (terminalToClose) {
						terminalToClose.dispose();
						await waitFor("failing terminal to close", () => !vscode.window.terminals.includes(terminalToClose));
					}
				} finally {
					try {
						const id = findFixtureSession(cwd, previous);
						if (id) await removeFixtureSession(id, previousTabs, failedClient);
					} finally {
						fs.rmSync(cwd, { recursive: true, force: true });
					}
				}
			}
		});
	});

	describe("Source Control", function () {
		const configuration = vscode.workspace.getConfiguration("scm");
		let previousAlwaysShowRepositories: boolean | undefined;

		before(async () => {
			previousAlwaysShowRepositories = configuration.inspect<boolean>("alwaysShowRepositories")?.globalValue;
			await configuration.update("alwaysShowRepositories", true, vscode.ConfigurationTarget.Global);
		});

		after(async () => {
			await configuration.update("alwaysShowRepositories", previousAlwaysShowRepositories, vscode.ConfigurationTarget.Global);
		});

		async function chooseScmMenu(label: string): Promise<void> {
			await vscode.commands.executeCommand("workbench.view.scm");
			// The Changes view's own menu offers view options; SCM actions belong to the Git repository's toolbar.
			const changes = ".scm-view.show-file-icons:not(.scm-history-view)";
			const repository = path.basename(workspace);
			const row = `${changes} .monaco-list-row[aria-label=${JSON.stringify(`${repository} Git`)}] .scm-provider`;
			await workbench.waitForNativeControl(`${row} .label-name`, repository);
			await workbench.waitForNativeListSettled(changes);
			await workbench.useNativeControl(row, undefined, "hover");
			await workbench.chooseToolbarAction(`${row} > .actions .action-label.codicon-toolbar-more`, label);
		}

		async function chooseScmCenterCommand(label: string): Promise<void> {
			// Repository commands do not need chat focus. Keep the chat hidden
			// during the transition from the palette to the Command Center picker.
			await vscode.window.showTextDocument(fixture, { preview: false });
			await workbench.choosePilotCommand(label, "center-from-palette");
		}

		for (const { label, expected } of [
			{ label: "Commit with omp", expected: ["Look at the git changes in this repository", "`git diff --staged`", "conventional commit message", "Don't push."] },
			// The session suite covers invoking scm.review by command id; these cases activate real controls.
			{ label: "Review Uncommitted Changes with omp", expected: ["file:line references", "most severe first", "Don't change files."] },
			{ label: "Write PR Description with omp", expected: ["Write a pull request title and description", "against the merge base", "testing done, risks", "Don't push or open anything."] },
		]) {
			for (const [source, activate] of [
				["Source Control menu", chooseScmMenu],
				["Command Palette", (command: string) => workbench.choosePilotCommand(command, "palette")],
				["Command Center", chooseScmCenterCommand],
			] as const) {
				it(`sends the repository prompt from ${label} in the ${source}`, async () => {
					await activate(label);
					const prompt = await readPrompt();
					for (const text of expected) assert.ok(prompt.includes(text), prompt);
				});
			}
		}

		for (const { label, choice, terminalName, argv } of [
			{ label: "Commit with omp in Terminal…", choice: "Commit", terminalName: "omp commit", argv: ["commit"] },
			{ label: "Commit with omp in Terminal…", choice: "Commit and Push", terminalName: "omp commit", argv: ["commit", "--push"] },
			{ label: "Commit with omp in Terminal…", choice: "Dry Run", terminalName: "omp commit", argv: ["commit", "--dry-run"] },
			{ label: "Open omp Git UI", terminalName: "omp git", argv: ["git"] },
		]) {
			async function checkTerminal(activate: (label: string) => Promise<void>): Promise<void> {
				const previous = new Set(vscode.window.terminals);
				const log = env("FAKE_OMP_LOG");
				const start = fs.statSync(log).size;
				try {
					await activate(label);
					if (choice) await workbench.pickByPlaceholder(`omp commit in ${path.basename(workspace)}`, choice);
					await waitFor(`${terminalName} terminal to open`, () => vscode.window.terminals.find(terminal => !previous.has(terminal) && terminal.name === terminalName));
					await waitFor(`${terminalName} to invoke the CLI in the repository`, () => {
						const rows = fs.readFileSync(log).subarray(start).toString("utf8").split("\n").filter(Boolean);
						return rows.some(line => {
							const entry = JSON.parse(line) as { kind?: string; cwd?: string; argv?: string[] };
							return entry.kind === "argv" && entry.cwd === workspace && JSON.stringify(entry.argv) === JSON.stringify(argv);
						});
					});
				} finally {
					const opened = vscode.window.terminals.filter(terminal => !previous.has(terminal) && terminal.name === terminalName);
					for (const terminal of opened) terminal.dispose();
					if (opened.length) await waitFor(`${terminalName} fixture terminals to close`, () => opened.every(terminal => !vscode.window.terminals.includes(terminal)));
				}
			}
			const action = `${label}${choice ? ` → ${choice}` : ""}`;
			it(`launches the repository terminal from ${action} in Source Control`, () => checkTerminal(chooseScmMenu));
			if (!choice || choice === "Dry Run") {
				it(`launches the repository terminal from ${action} in the Command Palette`, () => checkTerminal(command => workbench.choosePilotCommand(command, "palette")));
				it(`launches the repository terminal from ${action} in the Command Center`, () => checkTerminal(chooseScmCenterCommand));
			}
		}
	});

	describe("Editor actions", () => {
		it("hides mutation actions for a read-only file and hides selection actions at an empty caret", async () => {
			const config = vscode.workspace.getConfiguration("files", fixture);
			const target = vscode.ConfigurationTarget.Global;
			const include = config.inspect<Record<string, boolean>>("readonlyInclude")?.globalValue;
			const edit = "Edit with omp…";
			const addDocs = "Add Docs with omp";
			const send = "Send Selection to omp";
			const explain = "Explain Selection with omp";
			const ask = "Ask omp about Selection…";
			async function openMenu(selection: vscode.Range): Promise<void> {
				await vscode.window.showTextDocument(fixture, { preview: false, selection });
				await workbench.openEditorContextMenu();
			}
			try {
				await config.update("readonlyInclude", { ...include, [`**/${fixtureName}`]: true }, target);
				await openMenu(new vscode.Range(1, 0, 1, fixtureLines[1].length));
				await workbench.assertNativeMenu(["Write Tests with omp", send, explain, ask], [edit, addDocs]);
				await workbench.dismissNativeOverlay();
			} finally {
				await config.update("readonlyInclude", include, target);
			}
			await openMenu(new vscode.Range(1, 0, 1, 0));
			await workbench.assertNativeMenu(["Write Tests with omp", edit, addDocs], [send, explain, ask]);
			await workbench.dismissNativeOverlay();
		});

		for (const [label, firstLine, instruction] of [
			["Explain Selection with omp", "Explain this code:", undefined],
			["Write Tests with omp", `Write tests for ${fixtureName}:2.`, undefined],
			["Add Docs with omp", `Add documentation comments to ${fixtureName}:2.`, undefined],
			["Edit with omp…", `Edit ${fixtureName}:2: Correct the fixture setting`, "Correct the fixture setting"],
		] as const) {
			for (const source of ["editor context menu", "Command Palette", "Command Center"] as const) {
				it(`sends the selected lines from ${label} in the ${source}`, async () => {
					await vscode.window.showTextDocument(fixture, { preview: false, selection: new vscode.Range(1, 0, 1, fixtureLines[1].length) });
					if (source === "editor context menu") {
						await workbench.openEditorContextMenu();
						await workbench.chooseNativeMenu(label);
					} else await workbench.choosePilotCommand(label, source === "Command Palette" ? "palette" : "center-from-palette");
					if (instruction) await workbench.quickInput(`Edit with omp — ${fixtureName}:2`, { text: instruction });
					const prompt = await readPrompt();
					assert.equal(prompt.split("\n")[0], firstLine);
					assert.ok(prompt.includes(`${fixtureName}:2`), prompt);
					assert.ok(prompt.includes(fixtureLines[1]), prompt);
					assert.ok(!prompt.includes(fixtureLines[0]) && !prompt.includes(fixtureLines[2]), prompt);
				});
			}
		}

		it("sends the selected lines from the Edit with omp shortcut", async () => {
			await vscode.window.showTextDocument(fixture, { preview: false, selection: new vscode.Range(1, 0, 1, fixtureLines[1].length) });
			await workbench.pressPilotShortcut("e");
			await workbench.quickInput(`Edit with omp — ${fixtureName}:2`, { text: "Fix the shortcut fixture" });
			const prompt = await readPrompt();
			assert.equal(prompt.split("\n")[0], `Edit ${fixtureName}:2: Fix the shortcut fixture`);
			assert.ok(prompt.includes(fixtureLines[1]) && !prompt.includes(fixtureLines[0]) && !prompt.includes(fixtureLines[2]), prompt);
		});

		it("explains the file from the editor tab context menu", async () => {
			await vscode.window.showTextDocument(fixture, { preview: false });
			// Leave chat active so the action needs the file URI from the tab menu.
			await vscode.commands.executeCommand("ompPilot.openInEditor", session);
			const tab = `.tab[data-resource-name=${JSON.stringify(fixtureName)}]`;
			await workbench.waitForNativeListSettled(`.tabs-container:has(${tab})`);
			await workbench.useNativeControl(`.tabs-container ${tab}`, undefined, "right");
			await workbench.chooseNativeMenu("Explain File with omp");
			const prompt = await readPrompt();
			assert.ok(prompt.startsWith(`Explain ${fixtureName}:`), prompt);
			assert.ok(prompt.endsWith("Do not change any files."), prompt);
		});

		for (const [source, route] of [["Command Palette", "palette"], ["Command Center", "center-from-palette"]] as const) {
			it(`explains the active editor file from the ${source}`, async () => {
				await vscode.window.showTextDocument(fixture, { preview: false });
				await workbench.choosePilotCommand("Explain File with omp", route);
				const prompt = await readPrompt();
				assert.ok(prompt.startsWith(`Explain ${fixtureName}:`), prompt);
				assert.ok(prompt.endsWith("Do not change any files."), prompt);
			});
		}

		it("explains the Explorer file rather than the active editor", async () => {
			await vscode.commands.executeCommand("ompPilot.openInEditor", session);
			await vscode.commands.executeCommand("revealInExplorer", fixture);
			const explorerLabels = '.explorer-folders-view [role="treeitem"] .label-name';
			await workbench.waitForNativeControl(explorerLabels, fixtureName);
			await workbench.waitForNativeListSettled(".explorer-folders-view");
			await workbench.useNativeControl(explorerLabels, fixtureName, "right");
			await workbench.chooseNativeMenu("Explain File with omp");
			const prompt = await readPrompt();
			assert.ok(prompt.startsWith(`Explain ${fixtureName}:`), prompt);
			assert.ok(prompt.endsWith("Do not change any files."), prompt);
		});
	});

	describe("Explorer", () => {
		it("starts a ready session from an Explorer folder context menu", async () => {
			const previous = new Set(sessionIds());
			// Identify launches independently of the working directory under test.
			const launched = () => sessionIds().filter(id => !previous.has(id));
			const previousTabs = new Set(openTabs());
			const folder = fs.mkdtempSync(path.join(workspace, "native-context-folder-"));
			try {
				const log = env("FAKE_OMP_LOG");
				const logStart = fs.statSync(log).size;
				const label = path.basename(folder);
				const explorerLabels = '.explorer-folders-view [role="treeitem"] .label-name';
				await vscode.commands.executeCommand("revealInExplorer", vscode.Uri.file(folder));
				await workbench.waitForNativeControl(explorerLabels, label);
				await workbench.waitForNativeListSettled(".explorer-folders-view");
				await workbench.useNativeControl(explorerLabels, label, "right");
				await workbench.chooseNativeMenu("New Session");

				const id = await waitFor("Explorer session to start", () => launched()[0]);
				// The command opens the chat asynchronously; let it finish before stopping the host in cleanup.
				await waitFor("Explorer session chat tab to open", () => fixtureChatTabs(previousTabs, new Set([readMeta(id)?.title])).length > 0);
				const meta = await waitFor("Explorer session ready for prompts", () => {
					const current = readMeta(id);
					return current?.status === "idle" && current.ompPid && current.permissionState?.status === "ready" ? current : undefined;
				});
				assert.equal(meta.cwd, folder);
				const startup = fs.readFileSync(log).subarray(logStart).toString("utf8").split("\n").filter(Boolean)
					.map(line => JSON.parse(line) as { kind: string; pid: number; cwd?: string })
					.find(entry => entry.kind === "argv" && entry.pid === meta.ompPid);
				assert.ok(startup?.cwd, "expected fake omp to record the session process working directory");
				assert.equal(fs.realpathSync(startup.cwd), fs.realpathSync(folder));
				assert.deepEqual(launched(), [id], "the Explorer action should launch just one session");
			} finally {
				await runCleanups(launched().map(id => () => removeFixtureSession(id, previousTabs)));
				fs.rmSync(folder, { recursive: true, force: true });
			}
		});
	});

	describe("Problems", function () {
		let diagnostics: vscode.DiagnosticCollection;

		beforeEach(async () => {
			const collection = diagnosticsFixture();
			diagnostics = collection;
			let openedProblems = false;
			cleanupCaseFixture = async () => {
				collection.dispose();
				if (openedProblems) await vscode.commands.executeCommand("workbench.action.closePanel");
			};
			await vscode.window.showTextDocument(fixture);
			await vscode.commands.executeCommand("workbench.panel.markers.view.focus");
			openedProblems = true;
		});

		for (const source of ["Problems toolbar", "Command Palette", "Command Center"] as const) {
			it(`sends workspace errors, but not warnings, from the ${source}`, async () => {
				await workbench.waitForNativeControl(".markers-panel .marker-message", "Deprecated fixture setting");
				if (source === "Problems toolbar") await workbench.useNativeControl(".part.panel .action-label.codicon-wrench", fixWorkspace);
				else await workbench.choosePilotCommand(fixWorkspace, source === "Command Palette" ? "palette" : "center-from-palette");
				const prompt = await readPrompt();
				assert.ok(prompt.includes(`### ${fixtureName}\n- L2:1 error (fixture CTX01): Invalid fixture setting\n  \`broken setting\``), prompt);
				assert.ok(!prompt.includes("Deprecated fixture setting"), prompt);
			});
		}

		it("reports no workspace errors when Problems contains only a warning", async () => {
			const warnings = diagnostics.get(fixture)?.filter(diagnostic => diagnostic.severity === vscode.DiagnosticSeverity.Warning);
			diagnostics.set(fixture, warnings);
			await workbench.waitForNativeControl(".markers-panel .marker-message", "Deprecated fixture setting");
			await workbench.waitForNativeControl(".markers-panel .marker-message", "Invalid fixture setting", false);
			await workbench.prepareNotification();
			await workbench.useNativeControl(".part.panel .action-label.codicon-wrench", fixWorkspace);
			await workbench.waitForNotification("No errors in the workspace.");
		});

		it("sends only the selected diagnostic from the Problems row context menu", async () => {
			const message = "Invalid fixture setting";
			await workbench.useNativeControl(".markers-panel .marker-message", message, "hover");
			await workbench.useNativeControl(".markers-panel .monaco-list-row:has(.marker-icon.quickFix) .marker-message", message, "right");
			await workbench.chooseNativeMenu("Fix with omp");
			const prompt = await readPrompt();
			assert.ok(prompt.startsWith(`Fix this problem in ${fixtureName}:2:\n- line 2: error (fixture CTX01): ${message}\n`), prompt);
			assert.ok(prompt.includes("broken setting"), prompt);
			assert.ok(!prompt.includes("Deprecated fixture setting"), prompt);
		});

		async function checkCursorDiagnostics(activate: (label: string) => Promise<void>): Promise<void> {
			await workbench.prepareNotification();
			const editor = await vscode.window.showTextDocument(fixture, { preview: false });
			for (const line of [0, 1]) {
				editor.selection = new vscode.Selection(line, 2, line, 2);
				await activate("Fix Problems at Cursor with omp");
				if (line === 0) await workbench.waitForNotification("No problems at the cursor.");
			}
			const prompt = await readPrompt();
			assert.ok(prompt.startsWith(`Fix this problem in ${fixtureName}:2:\n- line 2: error (fixture CTX01): Invalid fixture setting\n`), prompt);
			assert.ok(prompt.includes("broken setting"), prompt);
			assert.ok(!prompt.includes("Deprecated fixture setting"), prompt);
		}

		for (const [source, route] of [["Command Palette", "palette"], ["Command Center", "center-from-palette"]] as const) {
			it(`fixes only diagnostics at the active editor cursor from the ${source}`, () => checkCursorDiagnostics(label => workbench.choosePilotCommand(label, route)));
		}

		for (const source of ["editor context menu", "editor tab", "Explorer file", "Command Palette", "Command Center"] as const) {
			it(`sends one file's errors and warnings from the ${source}`, async () => {
				await vscode.window.showTextDocument(fixture, { preview: false });
				if (source === "editor context menu") {
					await workbench.openEditorContextMenu();
				} else if (source === "Command Palette" || source === "Command Center") {
					await workbench.choosePilotCommand("Fix File Problems with omp", source === "Command Palette" ? "palette" : "center-from-palette");
				} else {
					// A webview, not the fixture editor, is active; the menu must pass the selected resource.
					await vscode.commands.executeCommand("ompPilot.openInEditor", session);
					if (source === "editor tab") {
						await workbench.waitForNativeListSettled(`.tabs-container:has(.tab[data-resource-name=${JSON.stringify(fixtureName)}])`);
						await workbench.useNativeControl(`.tabs-container .tab[data-resource-name=${JSON.stringify(fixtureName)}]`, undefined, "right");
					} else {
						await vscode.commands.executeCommand("revealInExplorer", fixture);
						await workbench.waitForNativeControl('.explorer-folders-view [role="treeitem"] .label-name', fixtureName);
						await workbench.waitForNativeListSettled(".explorer-folders-view");
						await workbench.useNativeControl('.explorer-folders-view [role="treeitem"] .label-name', fixtureName, "right");
					}
				}
				if (source !== "Command Palette" && source !== "Command Center") await workbench.chooseNativeMenu("Fix File Problems with omp");
				const prompt = await readPrompt();
				assert.ok(prompt.startsWith(`Fix the problems VS Code reports in ${fixtureName} (1 error and 1 warning):`), prompt);
				assert.ok(prompt.includes("- L2:1 error (fixture CTX01): Invalid fixture setting\n  `broken setting`"), prompt);
				assert.ok(prompt.includes("- L3:1 warning (fixture): Deprecated fixture setting\n  `deprecated setting`"), prompt);
			});
		}
	});
});
