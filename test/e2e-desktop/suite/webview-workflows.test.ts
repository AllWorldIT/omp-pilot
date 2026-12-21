// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { formatCost, formatTokens, summarize } from "../../../src/ext/transcripts";
import { sessionTranscripts, TranscriptUsage } from "../../../src/shared/cost";
import { findOmp, launchHost, readHostVersion, sendToHost } from "../../../src/shared/launch";
import { POLICY_SYNC_COMMAND } from "../../../src/shared/native-policy";
import { ompPaths } from "../../../src/shared/omp-paths";
import { OrganizeStore } from "../../../src/shared/organize";
import { type SessionMeta, type UiRequest, sessionDir } from "../../../src/shared/protocol";
import { readScheduler, schedulerPath, writeScheduler } from "../../../src/shared/scheduler";
import { MAX_CONCURRENT } from "../../../src/shared/scheduler-limit";
import { DevTools } from "./history-probe";
import { HostClient, env, hostPids, joinEditorGroups, readMeta, readQueue, sessionIds, waitFor } from "./util";
import { Workbench } from "./workbench";

const workspace = env("OMP_E2E_WORKSPACE");
const board = 'main[aria-label="Sessions board"]';
const global = vscode.ConfigurationTarget.Global;
const workspaceTarget = vscode.ConfigurationTarget.Workspace;

function webviewTabs(...labels: string[]): vscode.Tab[] {
	return vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab =>
		tab.input instanceof vscode.TabInputWebview && labels.includes(tab.label),
	);
}

function clickControl(workbench: Workbench, what: string, selector: string, matchChat = false): Promise<void> {
	return workbench.waitForWebview(what, `
		const control = doc.querySelector(${JSON.stringify(selector)});
		if (!control?.checkVisibility() || control.disabled) return false;
		control.scrollIntoView({ block: 'nearest', inline: 'nearest' });
		control.click();
		return true;
	`, matchChat);
}

describe("OMP Pilot — Webview workflows", () => {
	let workbench: Workbench;
	let nativeCase: Workbench | undefined;
	let cleanupBoardCase: (() => Promise<void>) | undefined;

	beforeEach(async () => {
		await joinEditorGroups();
		nativeCase = workbench = await Workbench.connect();
		await workbench.beginNativeCase();
	});

	afterEach(async function () {
		try {
			await nativeCase?.finishNativeCase(this.currentTest?.state === "failed");
		} finally {
			try {
				await cleanupBoardCase?.();
			} finally {
				cleanupBoardCase = undefined;
				nativeCase?.close();
				nativeCase = undefined;
			}
		}
	});

	function waitForChatView(what: string, body: string): Promise<void> {
		return workbench.waitForWebview(what, body, true);
	}
	function chooseComposerContext(label: string): Promise<void> {
		return waitForChatView(`choose ${label} from Add context`, `
			const option = [...doc.querySelectorAll('#composer-completion [role="option"]')].find(item =>
				item.checkVisibility() && item.querySelector('.plabel')?.textContent === ${JSON.stringify(label)});
			if (!option) return false;
			option.dispatchEvent(new doc.defaultView.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
			return true;
		`);
	}


	async function withChat(run: (id: string, cwd: string) => Promise<void>): Promise<void> {
		// Checkpoint actions can change the title without changing the session's working directory.
		const cwd = fs.mkdtempSync(path.join(workspace, "webview-chat-"));
		const previousTabs = new Set(vscode.window.tabGroups.all.flatMap(group => group.tabs));
		const session = () => sessionIds().map(readMeta).find(meta => meta?.cwd === cwd);
		try {
			await vscode.commands.executeCommand("ompPilot.newSession", cwd);
			const meta = await waitFor("fixture chat host and policy are ready", () => {
				const candidate = session();
				return candidate?.status === "idle" && candidate.permissionState?.status === "ready" && candidate.ompPid ? candidate : undefined;
			});
			workbench.targetChatByDirectory(cwd);
			await workbench.waitForRootActivity("ready");
			await run(meta.id, cwd);
		} finally {
			const meta = session();
			if (meta && meta.status !== "stopped") await sendToHost(meta, { t: "stop" });
			if (meta) await waitFor("fixture chat host exited", () => hostPids(meta.id).length === 0, 15_000);
			const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab => !previousTabs.has(tab) && tab.input instanceof vscode.TabInputWebview);
			if (tabs.length) await vscode.window.tabGroups.close(tabs);
			if (meta) fs.rmSync(sessionDir(meta.id), { recursive: true, force: true });
			fs.rmSync(cwd, { recursive: true, force: true });
			await vscode.commands.executeCommand("ompPilot.refresh");
		}
	}

	function fixtureLauncher() {
		const extension = vscode.extensions.getExtension("allworldit.omp-pilot");
		const omp = vscode.workspace.getConfiguration("ompPilot").get<string>("path");
		assert.ok(extension && omp, "the desktop suite must be using the configured fixture executable");
		const hostScript = path.join(extension.extensionPath, "out", "host.js");
		return { hostScript, omp, hostVersion: readHostVersion(hostScript), extraArgs: [] };
	}

	function waitForFixtureHost(id: string): Promise<SessionMeta> {
		return waitFor(`fixture host ${id} is idle with policy ready`, () => {
			const meta = readMeta(id);
			return meta?.status === "idle" && meta.permissionState?.status === "ready" ? meta : undefined;
		});
	}

	async function stopFixtureHost(id: string): Promise<void> {
		const meta = readMeta(id);
		if (meta && meta.status !== "stopped") await sendToHost(meta, { t: "stop" });
		await waitFor(`fixture host ${id} exited`, () => hostPids(id).length === 0, 15_000);
		fs.rmSync(sessionDir(id), { recursive: true, force: true });
	}

	async function withNarrowEditor(run: (desktop: DevTools) => Promise<void>): Promise<void> {
		const desktop = await DevTools.connect();
		try {
			const reply = await desktop.request<{ result: { value: number } }>("Runtime.evaluate", {
				expression: "document.querySelector('.part.editor').clientWidth", returnByValue: true,
			});
			const width = reply.result.value;
			assert.ok(width > 560, `desktop editor area too small to split: ${width}px`);
			const size = 320 / width;
			await vscode.commands.executeCommand("vscode.setEditorLayout", { orientation: 0, groups: [{ size }, { size: 1 - size }] });
			await vscode.commands.executeCommand("workbench.action.focusFirstEditorGroup");
			await run(desktop);
		} finally {
			desktop.close();
			await joinEditorGroups();
		}
	}
	it("scrolls long Todos inside a short editor split without moving the composer", () => withChat(async id => {
		const meta = readMeta(id);
		assert.ok(meta);
		const { client } = await HostClient.connect(meta.socket, "e2e-long-todos");
		const config = vscode.workspace.getConfiguration("workbench");
		const originalTheme = config.inspect<string>("colorTheme")?.globalValue;
		const tasks = Array.from({ length: 30 }, (_, i) => ({ content: `Check forecast ${i + 1}`, status: "pending" }));
		try {
			const settled = client.next("forecast fixture turn settled", frame => frame.t === "event" && frame.ev.type === "session_settled");
			client.send({ t: "rpc", cmd: { id: "forecast", type: "prompt", message: "echo Forecast checklist is ready." } });
			await settled;
			await waitForChatView("forecast reply replaces the empty starter", `
				return [...doc.querySelectorAll('.transcript .msg.assistant')].some(item => item.textContent.includes('Forecast checklist is ready.'));
			`);
			await vscode.commands.executeCommand("vscode.setEditorLayout", { orientation: 0, groups: [
				{ size: 0.62, groups: [{ size: 0.52 }, { size: 0.48 }] }, { size: 0.38 },
			] });
			await vscode.commands.executeCommand("workbench.action.focusFirstEditorGroup");
			client.send({ t: "rpc", cmd: { id: "long-todos", type: "get_test_emit",
				state: { todoPhases: [{ name: "Forecast", tasks }] }, frames: [{ type: "config_update" }] } });
			for (const [theme, cssClass] of [
				["Default Dark Modern", "vscode-dark"], ["Default Light Modern", "vscode-light"],
				["Default High Contrast", "vscode-high-contrast"], ["Default High Contrast Light", "vscode-high-contrast-light"],
			]) {
				await config.update("colorTheme", theme, global);
				await waitForChatView(`disclose Todos in ${theme}`, `
					const details = doc.querySelector('.todos details');
					const summary = details?.querySelector('summary');
					if (!doc.body.classList.contains(${JSON.stringify(cssClass)}) || doc.documentElement.clientWidth > 640
						|| doc.documentElement.clientHeight > 420 || !summary?.checkVisibility() || details.open
						|| doc.querySelector('.banner')?.checkVisibility()
						|| summary.querySelector('.todo-summary').textContent !== 'Todos 0/30') return false;
					const page = doc.scrollingElement;
					if (page.scrollHeight > page.clientHeight + 1) throw new Error('Collapsed pane did not fit: ' + page.scrollHeight + '/' + page.clientHeight);
					summary.focus();
					summary.click();
					return true;
				`);
				await waitForChatView(`last Todo and composer reachable in ${theme}`, `
					const page = doc.scrollingElement;
					const todos = doc.querySelector('.todos');
					const summary = todos.querySelector('summary');
					const composer = doc.querySelector('.composer');
					const last = todos.querySelector('.todo:last-child');
					if (!todos.querySelector('details').open || doc.activeElement !== summary) return false;
					const composerBottom = composer.getBoundingClientRect().bottom;
					if (page.scrollHeight > page.clientHeight + 1 || composerBottom > page.clientHeight + 1) {
						throw new Error('Todos overflowed the pane: pane=' + page.scrollHeight + '/' + page.clientHeight + ', composer bottom=' + composerBottom);
					}
					todos.scrollTop = todos.scrollHeight;
					const { left, top, width, height } = last.getBoundingClientRect();
					return todos.scrollTop > 0 && page.scrollTop === 0 && last.textContent.includes('Check forecast 30')
						&& last.contains(doc.elementFromPoint(left + width / 2, top + height / 2));
				`);
				await waitForChatView(`collapse Todos in ${theme}`, `
					const todos = doc.querySelector('.todos');
					todos.scrollTop = 0;
					todos.querySelector('summary').click();
					return !todos.querySelector('details').open;
				`);
			}
		} finally {
			client.close();
			await config.update("colorTheme", originalTheme, global);
			await joinEditorGroups();
		}
	}));

	it("keeps the last reported context usage readable after the chat stops", () => withChat(async id => {
		const meta = readMeta(id);
		assert.ok(meta);
		const { client } = await HostClient.connect(meta.socket, "e2e-stopped-context");
		try {
			client.send({ t: "rpc", cmd: { id: "known-usage", type: "get_test_emit",
				state: { contextUsage: { tokens: 73, contextWindow: 100, percent: 73 } }, frames: [{ type: "config_update" }] } });
			const openAndRead = `
				const popup = doc.querySelector('#usage-details');
				if (popup?.hidden) doc.querySelector('.footer .context-pill')?.click();
				const metrics = popup?.querySelector('[data-usage-section="context"] dl');
				const known = metrics?.checkVisibility() && [...metrics.querySelectorAll('dd')].map(dd => dd.textContent).join('/') === '73/100/27/73.0%';`;
			await waitForChatView("live popup shows the reported usage", `${openAndRead}
				if (!known) return false;
				doc.defaultView.performance.mark('fixture:before-context-stop');
				return true;`);
			client.send({ t: "stop" });
			await waitForChatView("restored stopped popup retains the counts with both actions disabled", `
				const perf = doc.defaultView.performance;
				const init = perf.getEntriesByName('omp-pilot:webview:init').at(-1);
				if (!init || init.startTime <= perf.getEntriesByName('fixture:before-context-stop')[0].startTime) return false;
				${openAndRead}
				return known && popup.querySelector('[data-context-compact]')?.getAttribute('aria-disabled') === 'true'
					&& popup.querySelector('[data-context-auto-compaction]')?.getAttribute('aria-disabled') === 'true'
					&& popup.innerText.includes('Session stopped');`);
		} finally { client.close(); }
	}));

	it("jumps from the header title and path to the latest human prompt without sending the draft", () => withChat(async (id, cwd) => {
		const meta = readMeta(id);
		assert.ok(meta);
		const { client } = await HostClient.connect(meta.socket, "e2e-last-human-prompt");
		const desktop = await DevTools.connect();
		const repeated = "Review the synthetic example again.";
		const draft = "Leave this draft unsent.";
		const tail = "Last synthetic assistant output";
		const target = '[data-row-key$=":second-human-prompt"]';
		let sequence = 0;
		const human = (messageId: string, attribution?: "agent") => ({
			type: "message_end", messageId, message: { role: "user", timestamp: Date.now() + sequence++, content: repeated, attribution },
		});
		const output = (messageId: string, text: string) => ({
			type: "message_end", messageId, message: { role: "assistant", timestamp: Date.now() + sequence++, content: [{ type: "text", text }] },
		});
		const visible = `function visible(row) {
			const view = doc.querySelector('.transcript').getBoundingClientRect();
			const box = row?.getBoundingClientRect();
			return row?.checkVisibility() && box.bottom > view.top && box.top < view.bottom;
		}`;
		const atTail = `visible([...doc.querySelectorAll('[data-row-key]')].find(row => row.dataset.rowKey.endsWith(':last-prompt-output')))`;
		try {
			await waitForChatView("the empty chat has no prompt shortcut target", `
				return doc.querySelector('button.jump-last-prompt')?.disabled === true;
			`);
			const fixtureId = "last-prompt-fixture";
			client.send({ t: "rpc", cmd: { id: fixtureId, type: "test_emit", frames: [
				human("first-human-prompt"), output("earlier-answer", "Earlier synthetic answer"), human("second-human-prompt"),
				human("agent-attributed-prompt", "agent"),
				...Array.from({ length: 80 }, (_, i) => output(`prompt-output-${i}`, `Synthetic output ${i}`)),
				output("last-prompt-output", tail),
			] } });
			await client.next("synthetic transcript event frames are acknowledged", frame => frame.t === "response" && frame.res.id === fixtureId);
			await waitForChatView("the transcript follows the fixture output, not the latest human prompt", `
				${visible}
				return ${atTail} && !visible(doc.querySelector(${JSON.stringify(target)}))
					&& doc.querySelector('.follow-output').ariaPressed === 'true';
			`);
			await waitForChatView("focus the composer for an unsent draft", `
				const field = doc.querySelector('vscode-textarea.input')?.wrappedElement;
				if (!field || field.disabled) return false;
				field.focus();
				return doc.hasFocus() && field.getRootNode().activeElement === field;
			`);
			await desktop.request("Input.insertText", { text: draft });
			await workbench.waitForDraft(draft);
			const startsBeforeNavigation = client.received.filter(frame => frame.t === "event" && frame.ev.type === "agent_start").length;
			for (const activation of ["title", "cwd", "Enter", "Space"] as const) {
				const keyboard = activation === "Enter" || activation === "Space";
				await waitForChatView(`activate last prompt through ${activation}`, `
					const button = doc.querySelector('.header > button.jump-last-prompt');
					const targetText = button?.querySelector(${JSON.stringify(`.${activation === "title" ? "title" : "cwd"}`)});
					if (!button?.checkVisibility() || button.disabled || !button.querySelector('.title')?.checkVisibility() || !button.querySelector('.cwd')?.checkVisibility()
						|| button.querySelector('.title').tabIndex >= 0 || button.querySelector('.cwd').tabIndex >= 0
						|| !button.previousElementSibling.matches('.dot') || !button.nextElementSibling.matches('.header-actions')) return false;
					button.focus({ preventScroll: true });
					if (!doc.hasFocus() || doc.activeElement !== button) return false;
					if (!${keyboard}) targetText.click();
					return true;
				`);
				if (keyboard) await workbench.pressActivationKey(activation);
				await waitForChatView(`${activation} reveals the second authored row and pauses Follow`, `
					${visible}
					const row = doc.querySelector(${JSON.stringify(target)});
					const button = doc.querySelector('.jump-last-prompt');
					return visible(row) && row.textContent.includes(${JSON.stringify(repeated)}) && !${atTail}
						&& doc.activeElement === button && doc.querySelector('.follow-output').ariaPressed === 'false'
						&& (!${keyboard} || (button.matches(':focus-visible') && parseFloat(getComputedStyle(button).outlineWidth) > 0));
				`);
				await workbench.waitForDraft(draft);
				await clickControl(workbench, "Jump to latest", '.header [aria-label="Jump to latest"]', true);
				await waitForChatView("Jump to latest still reaches the final assistant row", `${visible} return ${atTail};`);
				await clickControl(workbench, "resume following output", '.header .follow-output[aria-pressed="false"]', true);
				await waitForChatView("Follow output explicitly resumes", `return doc.querySelector('.follow-output').ariaPressed === 'true';`);
			}
			assert.equal(readMeta(id)?.cwd, cwd);
			assert.equal(readMeta(id)?.ompSessionFile, meta.ompSessionFile);
			assert.equal(client.received.filter(frame => frame.t === "event" && frame.ev.type === "agent_start").length,
				startsBeforeNavigation, "Reader navigation must not send another prompt");
		} finally {
			desktop.close();
			client.close();
		}
	}));


	it("wraps the missing executable path in Doctor and opens Set path with Enter", async () => {
		const config = vscode.workspace.getConfiguration("ompPilot");
		const original = config.inspect<string>("path")?.globalValue;
		const missing = path.join(workspace, `${"missing".repeat(30)}-omp-executable`);
		const picker = ".quick-input-widget .quick-input-title";
		try {
			await config.update("path", missing, global);
			await withNarrowEditor(async () => {
				await vscode.commands.executeCommand("ompPilot.doctor");
				await workbench.waitForWebview("the complete missing path wraps inside the narrow Doctor editor", `
					const detail = [...doc.querySelectorAll('.detail')].find(el => el.textContent === ${JSON.stringify(missing)});
					const viewport = doc.documentElement;
					if (!detail?.checkVisibility() || viewport.clientWidth > 322 || viewport.scrollWidth > viewport.clientWidth) return false;
					const range = doc.createRange();
					range.selectNodeContents(detail);
					const lines = [...range.getClientRects()];
					return lines.length > 1 && lines.every(line => line.left >= 0 && line.right <= viewport.clientWidth);
				`);
				await workbench.activateWebviewLink('a[href="command:ompPilot.setOmpPath"]', "Set path…");
				await workbench.waitForNativeControl(picker, "Select the omp executable");
				await workbench.dismissNativeOverlay();
				await workbench.waitForNativeControl(picker, "Select the omp executable", false);
				assert.equal(config.inspect<string>("path")?.globalValue, missing, "dismissing the picker must leave the configured path unchanged");
			});
		} finally {
			await vscode.window.tabGroups.close(webviewTabs("OMP Pilot Doctor"));
			await config.update("path", original, global);
		}
	});

	it("upgrades only the idle outdated host from Doctor and leaves the busy host on its build", async () => {
		const launcher = fixtureLauncher();
		const outdated = { ...launcher, hostVersion: "0.0.0" };
		assert.notEqual(outdated.hostVersion, launcher.hostVersion);
		const cwd = fs.mkdtempSync(path.join(workspace, "webview-doctor-"));
		const ids: string[] = [];
		let client: HostClient | undefined;
		try {
			const idleId = launchHost(outdated, { cwd, title: "Doctor idle host" });
			ids.push(idleId);
			const busyId = launchHost(outdated, { cwd, title: "Doctor busy host" });
			ids.push(busyId);
			const [idle, busy] = await Promise.all(ids.map(waitForFixtureHost));
			assert.equal(idle.hostVersion, outdated.hostVersion);
			assert.equal(busy.hostVersion, outdated.hostVersion);
			({ client } = await HostClient.connect(busy.socket, "e2e-doctor-idle-upgrade"));
			const promptId = randomUUID();
			const gate = path.join(cwd, "busy-turn-gate");
			client.send({ t: "rpc", cmd: { type: "prompt", id: promptId, message: `benchmark-composer 1 24 ${gate}` } });
			await client.next("old host produced output and is gated mid-turn", frame => frame.t === "event" && frame.ev.type === "subagent_event");
			await waitFor("only the second old host is working", () => readMeta(busyId)?.status === "working" && readMeta(idleId)?.status === "idle");
			await vscode.commands.executeCommand("ompPilot.refresh");
			await vscode.commands.executeCommand("ompPilot.doctor");
			await workbench.prepareNotification();
			await workbench.activateWebviewLink('a[href="command:ompPilot.doctor.upgradeIdleSessions"]', "Upgrade idle sessions");
			await workbench.waitForNotification(`Upgraded 1 of 1 idle session(s) to host ${launcher.hostVersion}. 1 busy session(s) left as they are.`);
			const replacement = await waitForFixtureHost(idleId);
			assert.equal(replacement.hostVersion, launcher.hostVersion);
			assert.notEqual(replacement.pid, idle.pid);
			assert.equal(replacement.ompSessionFile, idle.ompSessionFile);
			assert.equal(readMeta(busyId)?.pid, busy.pid);
			assert.equal(readMeta(busyId)?.status, "working");
			fs.writeFileSync(gate, ["24", ""].join("\n"));
			await client.next("the original busy host completed the gated prompt normally", frame => frame.t === "event" && frame.ev.type === "prompt_result"
				&& typeof frame.ev.id === "string" && (frame.ev.id === promptId || frame.ev.id.endsWith(`:${promptId}`))
				&& frame.ev.status === "completed");
			await client.next("the original busy host reported session settlement", frame => frame.t === "event" && frame.ev.type === "session_settled");
			await waitForFixtureHost(busyId);
			// Run the extension's status transition before checking that it hasn't queued a restart.
			await vscode.commands.executeCommand("ompPilot.refresh");
			await vscode.commands.executeCommand("ompPilot.doctor");
			await workbench.waitForWebview("Doctor sees the settled host still idle on the outdated build", `
				const row = [...doc.querySelectorAll('li .check')].find(item =>
					item.querySelector('.title')?.textContent === ${JSON.stringify(`${busy.title} (${busyId}): update available`)});
				return row?.checkVisibility() && row.querySelector('.detail')?.textContent.includes(
					${JSON.stringify(`Running (idle), host pid ${busy.pid}, host version ${outdated.hostVersion}.`)});
			`);
			const probeId = randomUUID();
			client.send({ t: "rpc", cmd: { type: "get_state", id: probeId } });
			const probe = await client.next("the original host is still answering requests", frame => frame.t === "response" && frame.res.id === probeId);
			assert.ok(probe.t === "response" && probe.res.success === true);
			const settled = readMeta(busyId);
			assert.equal(settled?.pid, busy.pid);
			assert.equal(settled?.hostVersion, outdated.hostVersion);
			assert.deepEqual(hostPids(busyId), [busy.pid]);
		} finally {
			client?.close();
			await vscode.window.tabGroups.close(webviewTabs("OMP Pilot Doctor"));
			await Promise.all(ids.map(stopFixtureHost));
			fs.rmSync(cwd, { recursive: true, force: true });
			await vscode.commands.executeCommand("ompPilot.refresh");
		}
	});

	type NativeFixtureRequest = Pick<UiRequest, "method"> & Record<string, unknown>;

	async function withNativeDialogs(requests: Record<string, NativeFixtureRequest>, run: (client: HostClient, session: string) => Promise<void>): Promise<void> {
		const cwd = fs.mkdtempSync(path.join(workspace, "webview-native-dialog-"));
		const script = path.join(cwd, "requests.json");
		const original = process.env.FAKE_OMP_REPLIES;
		const launch = () => {
			const plans = Object.fromEntries(Object.entries(requests).map(([prompt, uiRequest]) => [prompt, [{ uiRequest }]]));
			fs.writeFileSync(script, [JSON.stringify(plans), ""].join("\n"));
			process.env.FAKE_OMP_REPLIES = script;
			try {
				return launchHost(fixtureLauncher(), { cwd, title: "Native dialog fixture" });
			} finally {
				if (original === undefined) delete process.env.FAKE_OMP_REPLIES;
				else process.env.FAKE_OMP_REPLIES = original;
			}
		};
		let session: string | undefined;
		let client: HostClient | undefined;
		try {
			session = launch();
			const meta = await waitForFixtureHost(session);
			await vscode.commands.executeCommand("ompPilot.refresh");
			({ client } = await HostClient.connect(meta.socket, "e2e-native-dialog"));
			await run(client, session);
		} finally {
			client?.close();
			if (session !== undefined) await stopFixtureHost(session);
			await vscode.window.tabGroups.close(webviewTabs(...Object.values(requests).flatMap(request => typeof request.title === "string" ? [request.title] : [])));
			fs.rmSync(cwd, { recursive: true, force: true });
			await vscode.commands.executeCommand("ompPilot.refresh");
		}
	}

	async function requestNativeDialog(client: HostClient, prompt: string, method: string): Promise<string> {
		client.send({ t: "rpc", cmd: { type: "prompt", id: randomUUID(), message: prompt } });
		const event = await client.next(`OMP requested native ${method}`, frame => frame.t === "event" && frame.ev.type === "extension_ui_request" && frame.ev.method === method);
		assert.ok(event.t === "event" && typeof event.ev.id === "string");
		return event.ev.id;
	}

	function nativeDialogAnswers(id: string): unknown[] {
		return fs.readFileSync(env("FAKE_OMP_LOG"), "utf8").split("\n").filter(Boolean).flatMap(line => {
			const { cmd } = JSON.parse(line) as { cmd?: { type: string; id: string } };
			return cmd?.type === "extension_ui_response" && cmd.id === id ? [cmd] : [];
		});
	}

	async function expectNativeRequestPending(session: string, id: string, method: string): Promise<void> {
		const socket = readMeta(session)?.socket;
		assert.ok(socket);
		const { client, snapshot } = await HostClient.connect(socket, "e2e-inspect-native-request");
		try {
			assert.ok(snapshot.pendingUi.some(request => request.id === id && request.method === method), `original ${method} request must still be pending`);
			assert.deepEqual(nativeDialogAnswers(id), []);
		} finally {
			client.close();
		}
	}

	async function expectNativeAnswer(session: string, id: string, answer: Record<string, unknown>): Promise<void> {
		const answers = await waitFor(`OMP received the native answer for ${id}`, () => {
			const found = nativeDialogAnswers(id);
			return found.length > 0 ? found : undefined;
		});
		assert.deepEqual(answers, [{ type: "extension_ui_response", id, ...answer }]);
		await waitForFixtureHost(session);
	}

	async function desktopKey(desktop: DevTools, key: "Backspace" | "End" | "Tab"): Promise<void> {
		const windowsVirtualKeyCode = { Backspace: 8, End: 35, Tab: 9 }[key];
		for (const type of ["rawKeyDown", "keyUp"]) {
			await desktop.request("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode });
		}
	}

	it("keeps an ownerless native editor draft through composing Escape and cancels on ordinary Escape", () => {
		const title = "Edit the standalone note";
		const draft = "Draft being composed";
		return withNativeDialogs({ editor: { method: "editor", title, prefill: "" } }, async (client, session) => {
			const id = await requestNativeDialog(client, "editor", "editor");
			await workbench.waitForWebview("the native textarea owns keyboard focus", `
				return doc.querySelector('label[for="content"]')?.textContent === ${JSON.stringify(title)}
					&& doc.activeElement === doc.querySelector('textarea#content') && doc.hasFocus();
			`);
			await workbench.insertText(draft);
			await workbench.waitForWebview("deliver the Escape some IMEs send during composition", `
				const field = doc.querySelector('textarea#content');
				if (field?.value !== ${JSON.stringify(draft)} || !doc.hasFocus() || doc.activeElement !== field) return false;
				field.dispatchEvent(new doc.defaultView.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, isComposing: true }));
				return true;
			`);
			await workbench.waitForWebview("the native textarea retained the draft and focus", `
				return doc.hasFocus() && doc.activeElement?.id === 'content' && doc.activeElement.value === ${JSON.stringify(draft)};
			`);
			await expectNativeRequestPending(session, id, "editor");
			await workbench.dismissNativeOverlay(async () => {
				await expectNativeAnswer(session, id, { cancelled: true });
				await waitFor("native editor closed after cancellation", () => webviewTabs(title).length === 0);
			});
		});
	});

	it("ignores zero-result Enter in ownerless single-choice pickers but accepts an empty multi-select", () => {
		const selectTitle = "Choose a fixture color";
		const askTitle = "Which fixture color?";
		const multiTitle = "Which fixture colors?";
		const options = ["Amber", "Indigo"];
		const question = { id: "color", options: options.map(label => ({ label })) };
		const filter = "not-a-fixture-color";
		return withNativeDialogs({
			select: { method: "select", title: selectTitle, options },
			ask: { method: "ask", questions: [{ ...question, question: askTitle }] },
			multi: { method: "ask", questions: [{ ...question, question: multiTitle, multi: true }] },
		}, async (client, session) => {
			const desktop = await DevTools.connect();
			try {
				async function expectPicker(title: string, value: string, count: string, selectFilter = false): Promise<void> {
					await waitFor(`native picker “${title}” with ${count} and filter ${JSON.stringify(value)}`, async () => {
						const observation = await desktop.request<{ result: { value: boolean } }>("Runtime.evaluate", {
							expression: `(() => {
								const widget = [...document.querySelectorAll('.quick-input-widget')].find(el =>
									el.checkVisibility() && el.querySelector('.quick-input-title')?.textContent.trim() === ${JSON.stringify(title)});
								const input = widget?.querySelector('input');
								const badge = widget?.querySelector(${JSON.stringify((count.endsWith("Selected") ? ".quick-input-count" : ".quick-input-visible-count") + " .monaco-count-badge")});
								if (document.activeElement !== input || input?.value !== ${JSON.stringify(value)} || badge?.textContent !== ${JSON.stringify(count)}) return false;
								if (${selectFilter}) input.setSelectionRange(0, input.value.length);
								return true;
							})()`, returnByValue: true,
						});
						return observation.result.value === true;
					});
				}
				for (const [method, title, answer] of [
					["select", selectTitle, { value: "Indigo" }],
					["ask", askTitle, { answers: [{ id: "color", selectedOptions: ["Indigo"] }] }],
				] as const) {
					const id = await requestNativeDialog(client, method, method);
					await workbench.quickInput(title, { text: filter, accept: false });
					await expectPicker(title, filter, "0 Results");
					await workbench.quickInput(title, { key: "Enter" });
					await expectPicker(title, filter, "0 Results", true);
					await expectNativeRequestPending(session, id, method);
					await desktopKey(desktop, "Backspace");
					await expectPicker(title, "", method === "select" ? "2 Results" : "3 Results");
					await workbench.quickInput(title, { text: "Indigo", accept: false });
					await workbench.quickInput(title, { key: "Enter", focusedItem: "Indigo" });
					await expectNativeAnswer(session, id, answer);
				}
				const cancelled = await requestNativeDialog(client, "select", "select");
				await workbench.quickInput(selectTitle, { text: filter, accept: false });
				await expectPicker(selectTitle, filter, "0 Results");
				await workbench.quickInput(selectTitle, { key: "Escape" });
				await expectNativeAnswer(session, cancelled, { cancelled: true });

				const multi = await requestNativeDialog(client, "multi", "ask");
				await workbench.quickInput(multiTitle, { text: filter, accept: false });
				await expectPicker(multiTitle, filter, "0 Selected");
				await workbench.quickInput(multiTitle, { key: "Enter" });
				await expectNativeAnswer(session, multi, { answers: [{ id: "color", selectedOptions: [] }] });
			} finally {
				desktop.close();
			}
		});
	});

	it("shows the long native confirmation suffix before distinguishing No, Dismiss and OMP withdrawal", () => {
		const title = "Confirm the exact target";
		const suffix = "-do-not-delete.txt";
		const message = path.join(workspace, `${"longpath".repeat(350)}${suffix}`);
		return withNativeDialogs({ confirm: { method: "confirm", title, message } }, (client, session) => withNarrowEditor(async desktop => {
			async function openConfirmation(): Promise<string> {
				await vscode.commands.executeCommand("workbench.action.focusFirstEditorGroup");
				const id = await requestNativeDialog(client, "confirm", "confirm");
				await workbench.waitForWebview("confirmation opens on the prompt body rather than on a decision", `
					const prompt = doc.querySelector('#message');
					return doc.hasFocus() && prompt === doc.activeElement && prompt.querySelector('h1')?.textContent === ${JSON.stringify(title)};
				`);
				return id;
			}
			function answerConfirmation(id: string, answer: Record<string, unknown>): Promise<void> {
				return workbench.pressActivationKey("Enter", async () => {
					await expectNativeAnswer(session, id, answer);
					await waitFor(`answered confirmation ${id} closed`, () => webviewTabs(title).length === 0);
				});
			}
			const deny = await openConfirmation();
			await workbench.pressActivationKey("Enter");
			await workbench.waitForWebview("Enter before choosing leaves the narrow prompt open and scrollable", `
				const viewport = doc.documentElement;
				const prompt = doc.querySelector('#message');
				return doc.hasFocus() && prompt === doc.activeElement && viewport.clientWidth <= 322 && viewport.scrollWidth <= viewport.clientWidth
					&& prompt.scrollHeight > prompt.clientHeight && prompt.scrollWidth <= prompt.clientWidth;
			`);
			await expectNativeRequestPending(session, deny, "confirm");
			await desktopKey(desktop, "End");
			await workbench.waitForWebview("the target suffix is fully visible inside the prompt scrollport", `
				const prompt = doc.querySelector('#message');
				const text = prompt?.querySelector('p')?.firstChild;
				if (!text?.textContent.endsWith(${JSON.stringify(suffix)}) || prompt.scrollTop <= 0) return false;
				const range = doc.createRange();
				range.setStart(text, text.length - ${suffix.length});
				range.setEnd(text, text.length);
				const bounds = prompt.getBoundingClientRect();
				const lines = [...range.getClientRects()];
				return lines.length > 0 && lines.every(line => line.left >= bounds.left && line.right <= bounds.right
					&& line.top >= bounds.top && line.bottom <= bounds.bottom);
			`);
			await desktopKey(desktop, "Tab");
			await workbench.waitForWebview("Tab reaches Yes", "return doc.hasFocus() && doc.activeElement?.id === 'yes';");
			await desktopKey(desktop, "Tab");
			await workbench.waitForWebview("Tab reaches No", "return doc.hasFocus() && doc.activeElement?.id === 'no';");
			await answerConfirmation(deny, { confirmed: false });

			const dismiss = await openConfirmation();
			for (let index = 0; index < 3; index++) await desktopKey(desktop, "Tab");
			await workbench.waitForWebview("Tab reaches Dismiss", "return doc.hasFocus() && doc.activeElement?.id === 'dismiss';");
			await answerConfirmation(dismiss, { cancelled: true });

			const withdrawn = await openConfirmation();
			client.send({ t: "rpc", cmd: { type: "abort", id: randomUUID() } });
			await client.next("OMP withdrew the confirm request", frame => frame.t === "event" && frame.ev.type === "extension_ui_request"
				&& frame.ev.method === "cancel" && frame.ev.targetId === withdrawn);
			await waitForFixtureHost(session);
			await waitFor("withdrawn confirmation closed without answering it", () => webviewTabs(title).length === 0);
			assert.deepEqual(nativeDialogAnswers(withdrawn), []);
		}));
	});

	it("tracks only confirmed real /tree navigation and retains later output after reopening", async function () {
		this.timeout(90_000);
		const omp = findOmp();
		if (!omp) this.skip();
		const config = vscode.workspace.getConfiguration("ompPilot");
		const originalPath = config.inspect<string>("path")?.globalValue;
		const originalArgs = config.inspect<string[]>("extraArgs")?.globalValue;
		const settingsTarget = vscode.ConfigurationTarget.Workspace;
		const originalLocation = config.inspect<string>("chatLocation")?.workspaceValue;
		const cwd = fs.mkdtempSync(path.join(workspace, "webview-real-tree-"));
		const directory = path.join(cwd, "omp-sessions");
		fs.mkdirSync(directory);
		const transcriptId = randomUUID();
		const title = `Local tree fixture ${transcriptId.slice(0, 8)}`;
		const transcript = path.join(directory, `tree-${transcriptId}.jsonl`);
		const profile = `pilot-tree-${transcriptId}`;
		const { agentDir, configRoot } = ompPaths({ profile });
		const provider = "pilot-tree";
		const model = "local-tree-fixture";
		const now = Date.now();
		const earlierReply = "Earlier assistant branch context";
		const laterReply = "Later assistant output remains inspectable";
		const entryId = (index: number) => index.toString(16).padStart(8, "0");
		const earlierEntry = entryId(2);
		// Put the selected reply outside the newest 100 rows even before any live history refresh.
		const rowCount = 106;
		const journalTip = entryId(rowCount);
		const messages = Array.from({ length: rowCount }, (_, offset) => {
			const index = offset + 1;
			const assistant = index % 2 === 0;
			const text = index === 2 ? earlierReply : index === rowCount ? laterReply : `Tree fixture ${assistant ? "reply" : "request"} ${index}`;
			const timestamp = now + offset;
			return {
				type: "message", id: entryId(index), parentId: offset ? entryId(offset) : null, timestamp: new Date(timestamp).toISOString(),
				message: {
					role: assistant ? "assistant" : "user", content: [{ type: "text", text }], timestamp,
					...(assistant ? {
						api: "openai-completions", provider, model,
						usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } }, stopReason: "stop",
					} : {}),
				},
			};
		});
		fs.writeFileSync(transcript, [
			{ type: "session", version: 3, id: transcriptId, timestamp: new Date(now).toISOString(), cwd, title, titleSource: "user" },
			...messages,
		].map(line => JSON.stringify(line)).join("\n") + "\n");
		const previousSessions = new Set(sessionIds());
		let id: string | undefined;
		let observer: HostClient | undefined;
		const opened = () => sessionIds().filter(value => !previousSessions.has(value)).map(readMeta).find(meta => meta?.ompSessionFile === transcript);
		const jump = (edge: "start" | "latest") => clickControl(workbench, `Jump to ${edge}`, `.header [aria-label="Jump to ${edge}"]`, true);
		const waitForReply = (text: string, marked = false) => waitForChatView(`${text} is inspectable ${marked ? "with" : "without"} the active-context marker`, `
			const transcript = doc.querySelector('.transcript');
			const row = [...doc.querySelectorAll('.transcript > .msg.assistant:not(.transcript-pinned)')]
				.find(el => el.textContent.includes(${JSON.stringify(text)}));
			const view = transcript?.getBoundingClientRect();
			const box = row?.getBoundingClientRect();
			const marker = row?.querySelector(':scope > .tree-context-marker');
			return row?.checkVisibility() && box.bottom > view.top && box.top < view.bottom
				&& (${marked} ? marker?.checkVisibility() && marker.textContent === 'Active context selected here' : !marker);
		`);
		async function observeOmp(meta: SessionMeta): Promise<HostClient> {
			const { client } = await HostClient.connect(meta.socket, "e2e-real-tree");
			client.send({ t: "trace", enabled: true });
			return client;
		}
		async function ompLeaf(client: HostClient): Promise<{ leafId: string; messageEntryId?: string }> {
			client.send({ t: "rpc", cmd: { type: "get_tree", id: "read-leaf" } });
			const response = await client.next("real OMP get_tree response", frame => frame.t === "response" && frame.res.id === "read-leaf");
			assert.ok(response.t === "response" && response.res.success === true, "real OMP must answer get_tree");
			const data = response.res.data;
			assert.ok(data && typeof data === "object" && "leafId" in data && typeof data.leafId === "string" && "tree" in data && Array.isArray(data.tree));
			type Node = { entry: { id: string; type: string }; children: Node[] };
			const stack: { node: Node; messageEntryId?: string }[] = (data.tree as Node[]).map(node => ({ node }));
			while (stack.length) {
				const { node, messageEntryId } = stack.pop()!;
				const message = node.entry.type === "message" ? node.entry.id : messageEntryId;
				if (node.entry.id === data.leafId) return { leafId: data.leafId, messageEntryId: message };
				for (const child of node.children) stack.push({ node: child, messageEntryId: message });
			}
			assert.fail("OMP's reported leaf must exist in its real conversation tree");
		}
		function assertNoModelSubmission(client: HostClient): void {
			const submissions = client.received.flatMap(message => {
				if (message.t !== "trace" || message.direction !== "send") return [];
				const { type, message: text, summarize } = message.frame;
				// The host's own policy command is local, not a model turn.
				if (type === "prompt" && text === `/${POLICY_SYNC_COMMAND}`) return [];
				return type === "prompt" || type === "abort_and_prompt" || (type === "navigate_tree" && summarize !== false) ? [type] : [];
			});
			assert.deepEqual(submissions, [], "the tree workflow must not submit a model request");
		}
		async function navigateTo(target: string, confirm = false): Promise<void> {
			const mode = "Preserve context from the branch being left?";
			await workbench.sendComposerMessage("/tree");
			await workbench.pickByPlaceholder("Navigate to which conversation entry?", target);
			if (confirm) await workbench.pickByPlaceholder(mode, "Navigate without a summary");
			else {
				const modeInput = `.quick-input-widget input[placeholder$=${JSON.stringify(mode)}]`;
				await workbench.waitForNativeControl(modeInput, "");
				await workbench.dismissNativeOverlay();
				await workbench.waitForNativeControl(modeInput, "", false);
			}
			// The composer clears the local command only after the picker handler returns.
			await workbench.waitForDraft("");
		}
		try {
			// OMP restores the saved model before emitting ready. This isolated profile has no real
			// service or credential, and no prompt or summary is sent to it.
			fs.mkdirSync(agentDir, { recursive: true });
			fs.writeFileSync(path.join(agentDir, "models.yml"), [
				"providers:",
				`  ${provider}:`,
				"    baseUrl: http://127.0.0.1:1/v1",
				"    apiKey: fixture-only-not-a-credential",
				"    api: openai-completions",
				"    models:",
				`      - id: ${model}`,
				"",
			].join("\n"));
			await config.update("path", omp, global);
			await config.update("extraArgs", ["--profile", profile, "--session-dir", directory, "--offline"], global);
			await config.update("chatLocation", "editor", settingsTarget);
			const resume = vscode.commands.executeCommand("ompPilot.resumeFromHistory", cwd);
			await Promise.all([workbench.pickByPlaceholder("Resume an omp transcript in the background", title), resume]);
			const meta = await waitFor("real local OMP opens the prepopulated transcript without a model request", () => {
				const current = opened();
				if (current?.status === "stopped") throw new Error(`Local tree OMP failed to open: ${current.exitReason ?? "no reason reported"}`);
				return current?.status === "idle" && current.permissionState?.status === "ready" && current.ompPid ? current : undefined;
			});
			id = meta.id;
			const tab = await waitFor("editor tab created for the tree fixture", () => webviewTabs(title)[0]);
			workbench.targetChatByDirectory(cwd);
			await workbench.waitForRootActivity("ready");
			observer = await observeOmp(meta);
			// Real OMP can append activation metadata after the last message at startup.
			const initial = await ompLeaf(observer);
			assert.equal(initial.messageEntryId, journalTip);
			await waitForReply(laterReply);
			await jump("start");
			await waitForReply(earlierReply);

			await navigateTo(earlierReply);
			assert.equal((await ompLeaf(observer)).leafId, initial.leafId, "cancelling the mode picker must not move OMP's leaf");
			assert.equal(readMeta(meta.id)?.activeTreeEntry, undefined, "cancelling must not mark the earlier branch");
			await waitForReply(earlierReply);
			await navigateTo(earlierReply, true);
			const selected = await waitFor("Pilot records the verified active entry", () => readMeta(meta.id)?.activeTreeEntry);
			assert.equal(selected.entryId, earlierEntry);
			assert.equal((await ompLeaf(observer)).leafId, earlierEntry);
			// Do not request the old page again to observe the marker on this already loaded row.
			await waitForReply(earlierReply, true);
			await navigateTo(laterReply);
			assert.equal((await ompLeaf(observer)).leafId, earlierEntry, "cancelling a later selection must not move OMP's leaf");
			assert.equal(readMeta(meta.id)?.activeTreeEntry?.entryId, earlierEntry);
			await waitForReply(earlierReply, true);
			await jump("latest");
			await waitForReply(laterReply);

			assert.ok(await vscode.window.tabGroups.close(tab), "the live fixture editor closed");
			await waitFor("the live fixture editor is gone", () => webviewTabs(title).length === 0);
			await vscode.commands.executeCommand("ompPilot.openInEditor", meta.id);
			await waitFor("a new editor tab for the same live fixture", () => webviewTabs(title)[0]);
			await workbench.waitForRootActivity("ready");
			const running = readMeta(meta.id);
			assert.ok(running);
			assert.equal(running.pid, meta.pid);
			assert.equal(running.ompPid, meta.ompPid);
			assert.equal((await ompLeaf(observer)).leafId, earlierEntry);
			await jump("start");
			await waitForReply(earlierReply, true);
			await jump("latest");
			await waitForReply(laterReply);
			assertNoModelSubmission(observer);
			observer.close();
			observer = undefined;

			assert.equal(await sendToHost(running, { t: "stop" }), true);
			await waitFor("the old OMP host has stopped", () => readMeta(meta.id)?.status === "stopped" && hostPids(meta.id).length === 0, 15_000);
			await vscode.commands.executeCommand("ompPilot.resumeSession", meta.id, true);
			const restarted = await waitFor("a new real OMP process has replayed the same journal", () => {
				const current = readMeta(meta.id);
				if (!current || current.pid === running.pid) return;
				if (current.status === "stopped") throw new Error(`Local tree OMP failed to restart: ${current.exitReason ?? "no reason reported"}`);
				return current.status === "idle" && current.permissionState?.status === "ready" && current.ompPid ? current : undefined;
			});
			assert.notEqual(restarted.ompPid, running.ompPid);
			assert.equal(restarted.ompSessionFile, transcript);
			observer = await observeOmp(restarted);
			const restored = await ompLeaf(observer);
			const resumedSelectionIsCurrent = restored.leafId === earlierEntry;
			assert.equal(restarted.activeTreeEntry?.entryId, resumedSelectionIsCurrent ? earlierEntry : undefined,
				`Pilot selection must agree with the real restarted OMP leaf ${restored.leafId}`);
			await workbench.waitForRootActivity("ready");
			await jump("start");
			await waitForReply(earlierReply, resumedSelectionIsCurrent);
			await waitForChatView("restart selection marker agrees with OMP's actual leaf", `
				const marker = !!doc.querySelector('.tree-context-marker');
				const status = doc.querySelector('.tree-context-status');
				return ${resumedSelectionIsCurrent}
					? marker && status?.checkVisibility()
					: !marker && !status?.checkVisibility();
			`);
			await jump("latest");
			await waitForReply(laterReply);
			assertNoModelSubmission(observer);
		} finally {
			observer?.close();
			id ??= opened()?.id;
			try {
				if (id) {
					const current = readMeta(id);
					if (current && current.status !== "stopped") await sendToHost(current, { t: "stop" });
					await waitFor("local tree OMP host exits", () => hostPids(id!).length === 0, 15_000);
					fs.rmSync(sessionDir(id), { recursive: true, force: true });
				}
				fs.rmSync(configRoot, { recursive: true, force: true });
				fs.rmSync(cwd, { recursive: true, force: true });
			} finally {
				await config.update("path", originalPath, global);
				await config.update("extraArgs", originalArgs, global);
				await config.update("chatLocation", originalLocation, settingsTarget);
				const tabs = webviewTabs(title);
				if (tabs.length) await vscode.window.tabGroups.close(tabs);
				await vscode.commands.executeCommand("ompPilot.refresh");
			}
		}
	});
	it("keeps Find Next and Previous highlights unobstructed in a short narrow editor split", () => withChat(async () => {
		const token = `FIND-LAYOUT-${randomUUID()}`;
		for (const suffix of ["first", "middle", "last"]) {
			await workbench.sendComposerMessage(`echo ${token}-${suffix}`);
			await workbench.waitForRestoredAssistant(`${token}-${suffix}`);
			await workbench.waitForRootActivity("ready");
		}
		const windowConfig = vscode.workspace.getConfiguration("window");
		const originalZoom = windowConfig.inspect<number>("zoomLevel")?.globalValue;
		let terminalOpen = false;
		try {
			await windowConfig.update("zoomLevel", 3, global);
			await vscode.commands.executeCommand("workbench.action.splitEditor");
			await vscode.commands.executeCommand("workbench.action.splitEditor");
			await vscode.commands.executeCommand("workbench.action.terminal.toggleTerminal");
			terminalOpen = true;
			await waitForChatView("the editor split is both narrow and short", `
				const viewport = doc.querySelector('.transcript');
				const box = viewport?.getBoundingClientRect();
				return !!box && box.width < 600 && box.height < 420;
			`);
			await workbench.chooseChatSessionAction("Find in conversation");
			await waitForChatView("search the retained transcript", `
				const input = doc.querySelector('.find-input');
				if (!input?.checkVisibility()) return false;
				input.value = ${JSON.stringify(token)};
				input.dispatchEvent(new doc.defaultView.Event('input', { bubbles: true }));
				return true;
			`);
			await waitForChatView("Find indexes every matching prompt and reply", `
				return /\\d+\\/\\d+/.test(doc.querySelector('.find-status')?.textContent ?? '');
			`);
			async function assertVisibleHit(direction: "Next" | "Previous"): Promise<void> {
				await clickControl(workbench, `Find ${direction}`, `[aria-label="${direction} match"]`, true);
				await waitForChatView(`${direction} match stays visible inside the scrollport without covering it`, `
					const bar = doc.querySelector('.find-bar');
					const viewport = doc.querySelector('.transcript');
					const mark = doc.querySelector('.find-hit.current');
					if (!bar?.checkVisibility() || !viewport?.checkVisibility() || !mark?.checkVisibility()) return false;
					const barBox = bar.getBoundingClientRect();
					const viewBox = viewport.getBoundingClientRect();
					const hitBoxes = [...mark.getClientRects()];
					const top = viewBox.top + viewport.clientTop;
					const bottom = top + viewport.clientHeight;
					return viewport.scrollHeight > viewport.clientHeight && getComputedStyle(viewport).overflowY === 'auto'
						&& barBox.bottom <= viewBox.top && hitBoxes.length > 0 && hitBoxes.every(box => box.top >= top - 1 && box.bottom <= bottom + 1);
				`);
			}
			await assertVisibleHit("Next");
			await assertVisibleHit("Previous");
		} finally {
			if (terminalOpen) await vscode.commands.executeCommand("workbench.action.terminal.toggleTerminal");
			await vscode.commands.executeCommand("workbench.action.joinAllGroups");
			await windowConfig.update("zoomLevel", originalZoom, global);
		}
	}));
	it("applies model and thinking choices in fake OMP and uses the chosen model on the next turn", () => withChat(async id => {
		const ompSessionFile = await waitFor("chat settings transcript is allocated", () => readMeta(id)?.ompSessionFile);
		await waitForChatView("initial chat model is Fake Model", `
			return doc.querySelector('.model-setting .setting-value')?.textContent === 'Fake Model';
		`);
		await workbench.waitForEmptyChatBanner();
		await clickControl(workbench, "Thinking level control", '.thinking-setting [aria-haspopup="menu"]', true);
		await clickControl(workbench, "High thinking option", '.thinking-menu [data-level="high"]', true);
		await waitForChatView("host acknowledged high thinking", `
			return doc.querySelector('.thinking-setting .setting-value')?.textContent === 'high';
		`);
		const openModel = () => workbench.activateChatControl('.model-setting [aria-haspopup="menu"]', "Model: Fake Model");
		await openModel();
		await waitForChatView("opened Model filter owns keyboard focus", `
			return doc.hasFocus() && doc.activeElement?.matches('.picker vscode-textfield');
		`);
		await workbench.dismissNativeOverlay();
		await workbench.waitForComposerFocus("after Escape from the Model filter");
		await openModel();
		await waitForChatView("focus Star Fake Mini before pressing Enter", `
			const star = doc.querySelector('.picker [aria-label="Star Fake Mini"]');
			if (!star?.checkVisibility()) return false;
			star.focus();
			return doc.hasFocus() && doc.activeElement === star;
		`);
		await workbench.pressActivationKey("Enter");
		await waitForChatView("favorite moves to the top with Unstar still focused", `
			const first = doc.querySelector('.picker .prow');
			const unstar = first?.querySelector('[aria-label="Unstar Fake Mini"]');
			return doc.hasFocus() && first?.querySelector('.model-name')?.textContent === 'Fake Mini' &&
				unstar?.getAttribute('aria-pressed') === 'true' && doc.activeElement === unstar;
		`);
		await workbench.pressActivationKey("Enter");
		await clickControl(workbench, "Choose the confirmed unstarred model", '.picker .prow:has([aria-label="Star Fake Mini"]) [role="menuitemradio"]', true);
		await waitForChatView("host acknowledged Fake Mini", `
			return doc.querySelector('.model-setting .setting-value')?.textContent === 'Fake Mini';
		`);
		const token = `settings-${randomUUID()}`;
		const prompt = `echo ${token}`;
		await workbench.sendComposerMessage(prompt);
		await workbench.waitForFirstPromptWithoutBanner(prompt);
		await workbench.waitForRestoredAssistant(token);
		await waitFor("saved assistant turn came from Fake Mini", () => {
			return fs.readFileSync(ompSessionFile, "utf8").split("\n").filter(Boolean).some(line => {
				const message = (JSON.parse(line) as { message?: { role: string; provider?: string; model?: string; content: { text?: string }[] } }).message;
				return message?.role === "assistant" && message.provider === "fake" && message.model === "fake-mini" && message.content.some(part => part.text === token);
			});
		});
	}));

	it("drops selected transcript prose at the native composer caret", () => withChat(async () => {
		const prose = "Selected transcript prose";
		const draft = ["Before", "", "After"].join("\n");
		await workbench.sendComposerMessage(`echo ${prose}`);
		await workbench.waitForDraft("");
		await workbench.waitForRestoredAssistant(prose);
		await workbench.waitForRootActivity("ready");
		await workbench.activateChatControl("vscode-textarea.input", "Message omp");
		await workbench.waitForComposerFocus();
		await workbench.insertText(draft);
		await workbench.waitForDraft(draft);

		const drag = await workbench.dragAssistantProseToDraftLine(prose, 1);

		const expected = ["Before", prose, "After"].join("\n");
		try {
			await workbench.waitForDraft(expected);
			await waitForChatView("the native textarea contains the exact draft after the drop", `
				return doc.querySelector('vscode-textarea.input')?.shadowRoot?.querySelector('textarea')?.value === ${JSON.stringify(expected)};
			`);
		} catch (cause) {
			throw new Error(`${String(cause)}; drag=${JSON.stringify(drag)}`, { cause });
		}
	}));

	it("requires explicit replacement when Enter or Space activates a starter with a draft", () => withChat(async () => {
		const draft = "Keep my existing draft.";
		const starter = "Explain this project";
		const staged = "Explain this project: what it does, how the code is organized, the main entry points, and how to build, run and test it.";
		async function activateStarter(key: "Enter" | "Space"): Promise<void> {
			await waitForChatView(`focus starter “${starter}” before pressing ${key}`, `
				const button = [...doc.querySelectorAll('.starter')].find(el =>
					el.querySelector('.starter-title')?.textContent === ${JSON.stringify(starter)});
				if (!button?.checkVisibility()) return false;
				button.focus();
				return doc.hasFocus() && doc.activeElement === button;
			`);
			await workbench.pressActivationKey(key);
		}
		const dialog = "dialog[open]";
		async function activateDialogButton(label: "Cancel" | "Replace", key: "Enter" | "Space"): Promise<void> {
			await waitForChatView(`focus ${label} before trusted ${key} activation`, `
				const button = [...doc.querySelectorAll('dialog[open] vscode-button')].find(el => el.textContent.trim() === ${JSON.stringify(label)});
				if (!button?.checkVisibility()) return false;
				button.focus();
				return doc.hasFocus() && doc.activeElement === button;
			`);
			await workbench.pressActivationKey(key);
		}
		const confirmationVisible = `
			const dialog = doc.querySelector(${JSON.stringify(dialog)});
			return !!dialog?.checkVisibility() && dialog.textContent.includes('Replace draft?');
		`;

		await workbench.waitForEmptyChatBanner();
		await workbench.activateChatControl("vscode-textarea.input", "Message omp");
		await workbench.waitForComposerFocus();
		await workbench.insertText(draft);
		await workbench.waitForDraft(draft);

		await activateStarter("Enter");
		await waitForChatView("Enter opens the draft replacement confirmation", confirmationVisible);
		await workbench.waitForDraft(draft);
		await activateDialogButton("Cancel", "Enter");
		await workbench.waitForComposerFocus();
		await workbench.waitForDraft(draft);

		const since = Date.now();
		await vscode.commands.executeCommand("workbench.action.webview.reloadWebviewAction");
		await waitForChatView("reloaded chat initialized after canceling the starter", `
			const perf = doc.defaultView.performance;
			return perf.timeOrigin >= ${since} && perf.getEntriesByName('omp-pilot:webview:init').length > 0;
		`);
		await workbench.waitForDraft(draft);

		await activateStarter("Space");
		await waitForChatView("Space opens the draft replacement confirmation", confirmationVisible);
		await workbench.waitForDraft(draft);
		await activateDialogButton("Replace", "Space");
		await workbench.waitForDraft(staged);
		await workbench.waitForEmptyChatBanner();

		await workbench.clearDraft();
		await activateStarter("Enter");
		await workbench.waitForDraft(staged);
		await waitForChatView("an empty draft stages the starter without confirmation", `
			return !doc.querySelector(${JSON.stringify(dialog)});
		`);
	}));

	async function selectQueueNewTask(draft: string, authoredMessages = 0): Promise<void> {
		await workbench.activateChatControl('#busy-send-chooser label[for="queue-new-task"]', "Queue new task");
		await waitForChatView("Queue new task is the only selected option and the draft is unchanged", `
			const chooser = doc.getElementById('busy-send-chooser');
			const queue = chooser?.querySelector('input.queue-new-task:checked');
			const send = chooser?.querySelector('vscode-button.send-draft');
			return !!queue && chooser.querySelectorAll('input[type="radio"]:checked').length === 1
				&& send?.checkVisibility() && !send.disabled && send.textContent === 'Queue task'
				&& doc.querySelector('vscode-textarea.input')?.value === ${JSON.stringify(draft)}
				&& doc.querySelectorAll('.transcript .msg.user').length === ${authoredMessages};
		`);
	}

	it("queues a draft with the Send arrow after selecting Queue new task without starting a paused queue", () => withChat(async id => {
		const draft = "Review tests :: find gaps; list fixes\nFocus on the parser.";
		await workbench.activateChatControl("vscode-textarea.input", "Message omp");
		await workbench.waitForComposerFocus();
		await workbench.insertText(draft);
		await workbench.waitForDraft(draft);
		await workbench.activateChatControl("vscode-button.send-options", "Send options");
		await waitForChatView("idle Send options show two radios, with Send immediately selected and focused", `
			const trigger = doc.querySelector('vscode-button.send-options');
			const chooser = doc.getElementById(trigger?.getAttribute('aria-controls'));
			const radios = [...chooser?.querySelectorAll('input[type="radio"]') ?? []].filter(radio => radio.checkVisibility());
			const immediate = radios.find(radio => radio.id === 'send-now');
			const queue = radios.find(radio => radio.id === 'queue-new-task');
			const send = chooser?.querySelector('vscode-button.send-draft');
			return trigger?.getAttribute('aria-expanded') === 'true' && radios.length === 2
				&& immediate?.checked && !immediate.disabled && immediate.labels[0]?.textContent.trim() === 'Send immediately'
				&& queue && !queue.checked && !queue.disabled && queue.labels[0]?.textContent.trim() === 'Queue new task'
				&& send?.checkVisibility() && !send.disabled && send.textContent === 'Send'
				&& doc.hasFocus() && doc.activeElement === immediate;
		`);
		await workbench.waitForDraft(draft);
		assert.equal(readQueue(id)?.tasks.length ?? 0, 0, "opening Send options must not queue the draft");
		await selectQueueNewTask(draft);
		assert.equal(readQueue(id)?.tasks.length ?? 0, 0, "selecting Queue new task must not queue the draft");
		await workbench.activateChatControl('vscode-button.send-options[aria-expanded="true"]', "Send options");
		await waitForChatView("dismissing Send options leaves Queue new task selected for this draft", `
			const hint = doc.querySelector('.busy-send-hint');
			return doc.querySelector('vscode-button.send-options')?.getAttribute('aria-expanded') === 'false'
				&& hint?.checkVisibility() && hint.textContent === 'Enter: Queue new task'
				&& doc.querySelector('vscode-textarea.input')?.value === ${JSON.stringify(draft)}
				&& !doc.querySelector('.transcript .msg.user');
		`);
		await workbench.activateChatControl("vscode-textarea.input", "Message omp");
		await workbench.waitForComposerFocus();
		assert.equal(readQueue(id)?.tasks.length ?? 0, 0, "dismissing Send options must not queue the draft");
		await workbench.activateChatControl('vscode-button.send[aria-label="Queue new task"]', "Queue new task");
		await workbench.waitForComposerFocus();
		await workbench.waitForDraft("");
		await waitForChatView("chat confirms the queued task without posting a user prompt", `
			return !doc.querySelector('.transcript .msg.user') && [...doc.querySelectorAll('.transcript .notice.info')]
				.some(notice => notice.checkVisibility() && notice.textContent.includes('Queued task: Review tests'));
		`);
		const queue = await waitFor("queued draft persisted", () => {
			const snapshot = readQueue(id);
			return snapshot?.tasks.length ? snapshot : undefined;
		});
		assert.equal(queue.autoRun, false);
		assert.deepEqual(queue.tasks.map(task => [task.title, task.status, task.notes, task.subtasks.map(sub => sub.title)]), [
			["Review tests", "pending", "Focus on the parser.", ["find gaps", "list fixes"]],
		]);
	}));

	it("queues one new task from Send options during a turn and restores follow-up delivery", () => withChat(async (id, cwd) => {
		const meta = readMeta(id);
		assert.ok(meta?.ompPid);
		const { client } = await HostClient.connect(meta.socket, "e2e-queue-new-task-working");
		try {
			const promptId = randomUUID();
			const gate = path.join(cwd, "queue-new-task-turn-gate");
			client.send({ t: "rpc", cmd: { type: "prompt", id: promptId, message: `benchmark-composer 1 24 ${gate}` } });
			await client.next("current turn reaches the first gated chunk", frame => frame.t === "event" && frame.ev.type === "subagent_event");
			await workbench.waitForRootActivity("working");

			const log = env("FAKE_OMP_LOG");
			const start = fs.statSync(log).size;
			const deliveries = () => fs.readFileSync(log).subarray(start).toString("utf8").split("\n").filter(Boolean).flatMap(line => {
				const { pid, cmd } = JSON.parse(line) as { pid: number; cmd?: { type: string; message?: string; streamingBehavior?: string } };
				if (pid !== meta.ompPid || !cmd || cmd.message === `/${POLICY_SYNC_COMMAND}`) return [];
				const { type, message, streamingBehavior } = cmd;
				return type === "prompt" || type === "abort_and_prompt" || type === "abort" ? [{ type, message, streamingBehavior }] : [];
			});
			const draft = "Review busy queue :: inspect delivery; check persistence\nKeep the current turn intact.";
			await workbench.activateChatControl("vscode-textarea.input", "Message omp");
			await workbench.waitForComposerFocus();
			await workbench.insertText(draft);
			await workbench.waitForDraft(draft);
			await workbench.activateChatControl("vscode-button.send-options", "Send options");
			await workbench.activateChatControl('.busy-send-options label[for="busy-send-followUp"]', "Queue follow-up");
			await selectQueueNewTask(draft, 1);
			assert.equal(readQueue(id)?.tasks.length ?? 0, 0, "selecting Queue new task must not queue the draft");
			assert.deepEqual(deliveries(), [], "selecting a delivery must not send or interrupt the turn");
			await workbench.activateChatControl("#busy-send-chooser vscode-button.send-draft", "Queue task");

			await workbench.waitForComposerFocus();
			await workbench.waitForDraft("");
			await waitForChatView("the one-time queue receipt is announced and follow-up delivery returns", `
				return doc.querySelector('.prompt-status')?.textContent === 'Task queued.'
					&& doc.querySelector('.busy-send-hint')?.textContent === 'Enter: Queue follow-up'
					&& doc.querySelectorAll('.transcript .msg.user').length === 1;
			`);
			const queue = readQueue(id);
			assert.ok(queue, "the acknowledged task must be persisted");
			assert.equal(queue.autoRun, false);
			assert.deepEqual(queue.tasks.map(task => [task.title, task.status, task.notes, task.subtasks.map(sub => sub.title)]), [
				["Review busy queue", "pending", "Keep the current turn intact.", ["inspect delivery", "check persistence"]],
			]);
			assert.deepEqual(deliveries(), [], "queuing the task must not send a model prompt or interrupt the turn");
			await workbench.waitForRootActivity("working");

			const followUp = "Now continue with the ordinary follow-up.";
			await workbench.insertText(followUp);
			await workbench.waitForDraft(followUp);
			await workbench.pressActivationKey("Enter");
			await workbench.waitForDraft("");
			assert.deepEqual(deliveries(), [{ type: "prompt", message: followUp, streamingBehavior: "followUp" }]);

			fs.writeFileSync(gate, ["24", ""].join("\n"));
			await client.next("the original turn completes normally after release", frame => frame.t === "event" && frame.ev.type === "prompt_result"
				&& typeof frame.ev.id === "string" && (frame.ev.id === promptId || frame.ev.id.endsWith(`:${promptId}`))
				&& frame.ev.status === "completed");
			await client.next("the session settles after the ordinary follow-up", frame => frame.t === "event" && frame.ev.type === "session_settled");
			assert.deepEqual(readQueue(id)?.tasks.map(task => [task.id, task.status]), [[queue.tasks[0].id, "pending"]]);
		} finally {
			client.close();
		}
	}));

	async function queueMixedAttachments(id: string, cwd: string, activeTurn?: {
		problem: string;
		releaseTurn: () => Promise<void>;
	}): Promise<void> {
		const title = `echo queued-mixed-${randomUUID()}`;
		const details = "Inspect @problems before replying.";
		const draft = activeTurn ? `${title}\n${details}` : title;
		const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYPj/HwADAgH/5ncLrgAAAABJRU5ErkJggg==";
		const mimeType = "image/png";
		const bytes = Buffer.from(png, "base64");
		const pastedName = "clipboard.txt";
		const pastedBytes = Buffer.from(["Pasted task attachment.", "\tKeep this whitespace.\x20", ""].join("\n"));
		const pickedName = "picked-task.txt";
		const pickedFile = path.join(cwd, pickedName);
		const pickedContents = ["Picked task attachment.", ""].join("\n");
		fs.writeFileSync(pickedFile, pickedContents, { flag: "wx" });
		const pid = readMeta(id)?.ompPid;
		assert.ok(pid);
		const log = env("FAKE_OMP_LOG");
		const start = fs.statSync(log).size;
		const deliveries = () => fs.readFileSync(log).subarray(start).toString("utf8").split("\n").filter(Boolean).flatMap(line => {
			const entry = JSON.parse(line) as { pid: number; cmd?: { type: string; message?: string; images?: unknown } };
			const { cmd } = entry;
			return entry.pid === pid && (cmd?.type === "prompt" || cmd?.type === "abort_and_prompt" || cmd?.type === "abort")
				&& cmd.message !== `/${POLICY_SYNC_COMMAND}` ? [cmd] : [];
		});

		await workbench.activateChatControl("vscode-textarea.input", "Message omp");
		await workbench.waitForComposerFocus();
		await workbench.insertText(draft);
		await workbench.waitForDraft(draft);
		await waitForChatView("paste the PNG and text file into the focused composer", `
			const input = doc.querySelector('vscode-textarea.input');
			const field = input?.shadowRoot?.querySelector('textarea');
			if (!field || !doc.hasFocus() || input.shadowRoot.activeElement !== field) return false;
			const win = doc.defaultView;
			const bytes = win.Uint8Array.from(win.atob(${JSON.stringify(png)}), ch => ch.charCodeAt(0));
			const pastedBytes = new win.Uint8Array(${JSON.stringify([...pastedBytes])});
			const clipboardData = new win.DataTransfer();
			clipboardData.items.add(new win.File([bytes], 'clipboard.png', { type: ${JSON.stringify(mimeType)} }));
			clipboardData.items.add(new win.File([pastedBytes], ${JSON.stringify(pastedName)}, { type: 'text/plain' }));
			field.dispatchEvent(new win.ClipboardEvent('paste', { bubbles: true, composed: true, cancelable: true, clipboardData }));
			return true;
		`);
		await waitForChatView("the pasted PNG is visible in the attachment tray", `
			const preview = doc.querySelector('.attachments .att-image[title="clipboard.png"] img');
			return !!preview?.checkVisibility() && preview.naturalWidth === 1 && preview.naturalHeight === 1;
		`);
		await clickControl(workbench, "Add context", '[aria-label="Add context"]', true);
		await chooseComposerContext("@File…");
		await workbench.pickByPlaceholder("Search files to attach", pickedName);
		await waitForChatView("the pasted and picker-selected files are both in the attachment tray", `
			const files = [...doc.querySelectorAll('.attachments .att-file')];
			return files.length === 2 && ${JSON.stringify([pastedName, pickedFile])}.every(title =>
				files.some(file => file.title === title && file.checkVisibility()));
		`);
		await workbench.waitForDraft(draft);
		await workbench.activateChatControl("vscode-button.send-options", "Send options");
		await selectQueueNewTask(draft, activeTurn ? 1 : 0);
		assert.equal(readQueue(id)?.tasks.length ?? 0, 0, "selecting a delivery must not queue the draft");
		assert.deepEqual(deliveries(), [], "selecting a delivery must not send or interrupt a turn");
		await workbench.activateChatControl("#busy-send-chooser vscode-button.send-draft", "Queue task");

		const queue = await waitFor("the task is saved in the queue", () => {
			const snapshot = readQueue(id);
			return snapshot?.tasks.length ? snapshot : undefined;
		});
		assert.equal(queue.autoRun, false);
		assert.deepEqual(queue.tasks.map(task => ({ title: task.title, status: task.status, images: task.images })), [{
			title,
			status: "pending",
			images: [{ sha256: createHash("sha256").update(bytes).digest("hex"), mimeType, size: bytes.length }],
		}]);
		const [task] = queue.tasks;
		await workbench.waitForDraft("");
		await waitForChatView("all accepted attachments are cleared from the tray", `return !doc.querySelector('.attachments :is(.att-image, .att-file)');`);
		if (activeTurn) {
			await waitForChatView("the one-time queue receipt is announced and steer delivery returns without posting a user prompt", `
				const hint = doc.querySelector('.busy-send-hint');
				return doc.querySelector('.prompt-status')?.textContent === 'Task queued.'
					&& hint?.checkVisibility() && hint.textContent === 'Enter: Steer current turn'
					&& doc.querySelectorAll('.transcript .msg.user').length === 1;
			`);
			await workbench.activateChatControl('vscode-button.send-options[aria-expanded="false"]', "Send options");
			await waitForChatView("reopening Send options shows Steer current turn as the only selected option", `
				const chooser = doc.getElementById('busy-send-chooser');
				const radios = [...chooser?.querySelectorAll('input[type="radio"]') ?? []].filter(radio => radio.checkVisibility());
				const selected = radios.filter(radio => radio.checked);
				return radios.length === 4 && selected.length === 1 && selected[0].id === 'busy-send-steer';
			`);
			await workbench.activateChatControl('vscode-button.send-options[aria-expanded="true"]', "Send options");
			await workbench.waitForRootActivity("working");
			assert.deepEqual(task.subtasks, []);
			assert.ok(task.notes?.startsWith(`${details}\n\n---\n**Context from VS Code**`), "captured VS Code context follows the draft details in the task notes");
			assert.ok(task.notes?.includes(activeTurn.problem), "the task must persist the actual diagnostic, not just the mention");
			assert.equal(task.files?.length, 2);
			assert.ok(task.files?.some(file => "path" in file && file.path === pickedFile), "the picker file must remain a reference");
			const pastedHash = createHash("sha256").update(pastedBytes).digest("hex");
			assert.ok(task.files?.some(file => "sha256" in file && file.name === pastedName && file.sha256 === pastedHash), "the pasted file must be saved with the task");
		}
		assert.deepEqual(deliveries(), [], "queuing the attachments must not send a chat prompt, interrupt a turn, or start the paused queue");

		await activeTurn?.releaseTurn();
		await vscode.commands.executeCommand("ompPilot.tasks.start", id);
		await waitFor("the queued task with mixed attachments completes", () => readQueue(id)?.tasks.some(entry => entry.id === task.id && entry.status === "done"));
		const dispatched = deliveries();
		assert.deepEqual(dispatched.map(cmd => ({ type: cmd.type, firstLine: cmd.message?.split("\n", 1)[0], images: cmd.images })), [{
			type: "prompt",
			firstLine: `[Task 1/1 from the queue] ${title}`,
			images: [{ type: "image", mimeType, data: png }],
		}]);
		const lines = dispatched[0].message?.split("\n") ?? [];
		const attachmentHeading = lines.indexOf("Attached files (read them with your read tool):");
		assert.ok(attachmentHeading > 0, "the queued prompt must include the chat attachment section");
		if (activeTurn) {
			assert.equal(lines.slice(2, attachmentHeading - 1).join("\n"), task.notes, "dispatch must use the context captured at enqueue, not the current Problems view");
		}
		const paths = lines.slice(attachmentHeading + 1).filter(line => line.startsWith("- ")).map(line => {
			const entry = /^- (.+) \([^()]+\)$/.exec(line);
			assert.ok(entry, `expected an attachment path with metadata: ${line}`);
			return entry[1];
		});
		assert.equal(paths.length, 2);
		assert.ok(paths.includes(pickedFile), "the prompt must reference the original picker-selected path");
		assert.equal(fs.readFileSync(pickedFile, "utf8"), pickedContents);
		const pastedFile = paths.find(file => file !== pickedFile);
		assert.ok(pastedFile && path.isAbsolute(pastedFile), "the prompt must reference a readable path for the pasted bytes");
		assert.deepEqual(fs.readFileSync(pastedFile), pastedBytes);
	}

	it("queues mixed attachments while paused and delivers them when started", () => withChat(queueMixedAttachments));

	it("queues a new task with mixed attachments and @ context during an active turn", () => withChat(async (id, cwd) => {
		const meta = readMeta(id);
		assert.ok(meta?.ompPid);
		const { client } = await HostClient.connect(meta.socket, "e2e-queue-mixed-task");
		const diagnostics = vscode.languages.createDiagnosticCollection("queue-mixed-task");
		try {
			const problem = "Diagnostic visible when the new task was queued.";
			const problemFile = vscode.Uri.file(path.join(cwd, "queue-problem.txt"));
			fs.writeFileSync(problemFile.fsPath, ["Problem fixture.", ""].join("\n"), { flag: "wx" });
			const range = new vscode.Range(0, 0, 0, 1);
			diagnostics.set(problemFile, [new vscode.Diagnostic(range, problem, vscode.DiagnosticSeverity.Warning)]);
			await waitFor("the problem is visible to VS Code", () => vscode.languages.getDiagnostics(problemFile).some(item => item.message === problem));

			const promptId = randomUUID();
			const gate = path.join(cwd, "queue-mixed-task-turn-gate");
			client.send({ t: "rpc", cmd: { type: "prompt", id: promptId, message: `benchmark-composer 1 24 ${gate}` } });
			await client.next("current turn reaches the first gated chunk", frame => frame.t === "event" && frame.ev.type === "subagent_event");
			await workbench.waitForRootActivity("working");

			await queueMixedAttachments(id, cwd, {
				problem,
				async releaseTurn() {
					const updated = "Diagnostic changed after the new task was queued.";
					diagnostics.set(problemFile, [new vscode.Diagnostic(range, updated, vscode.DiagnosticSeverity.Warning)]);
					await waitFor("VS Code now shows the updated diagnostic", () => vscode.languages.getDiagnostics(problemFile).some(item => item.message === updated));
					fs.writeFileSync(gate, ["24", ""].join("\n"));
					await client.next("the original turn completes normally after release", frame => frame.t === "event" && frame.ev.type === "prompt_result"
						&& typeof frame.ev.id === "string" && (frame.ev.id === promptId || frame.ev.id.endsWith(`:${promptId}`))
						&& frame.ev.status === "completed");
					await client.next("the session settles before the queue is started", frame => frame.t === "event" && frame.ev.type === "session_settled");
				},
			});
		} finally {
			diagnostics.dispose();
			client.close();
		}
	}));

	it("sends a file selected through the chat attachment picker", () => withChat(async (id, cwd) => {
		const file = path.join(cwd, "chat-attachment-fixture.txt");
		fs.writeFileSync(file, "Disposable chat attachment.\n", { flag: "wx" });
		try {
			await clickControl(workbench, "Add context", '[aria-label="Add context"]', true);
			await chooseComposerContext("@File…");
			await workbench.pickByPlaceholder("Search files to attach", path.basename(file));
			await waitForChatView("attachment tray shows the exact selected file", `
				const pill = doc.querySelector('.attachments .att-file');
				return pill?.checkVisibility() && pill.title === ${JSON.stringify(file)}
					&& pill.querySelector('.draft-context-label')?.textContent === ${JSON.stringify(path.basename(file))};
			`);
			await workbench.sendComposerMessage("Attachment picker fixture prompt");
			await waitFor("OMP receives the attached path in the user message", () => {
				const transcript = readMeta(id)?.ompSessionFile;
				return transcript && fs.readFileSync(transcript, "utf8").trim().split("\n").some(line => {
					const message = (JSON.parse(line) as { message?: { role: string; content: { text?: string }[] } }).message;
					return message?.role === "user" && message.content.some(part =>
						part.text?.startsWith("Attachment picker fixture prompt") && part.text.includes(`- ${file} (`));
				});
			});
			await waitForChatView("attachment is cleared after admission", `return !doc.querySelector('.attachments .att-file');`);
		} finally {
			fs.rmSync(file);
		}
	}));

	it("adds non-file context after the draft selection without replacing it", () => withChat(async () => {
		const prefix = "Review ";
		const selection = "this selection";
		const suffix = " before replying.";
		const draft = prefix + selection + suffix;
		const selectedEnd = prefix.length + selection.length;
		await waitForChatView("draft has a nonempty selection in the middle", `
			const input = doc.querySelector('vscode-textarea.input');
			const field = input?.shadowRoot?.querySelector('textarea');
			if (!input?.checkVisibility() || !field || field.disabled) return false;
			field.focus();
			field.value = ${JSON.stringify(draft)};
			field.setSelectionRange(${prefix.length}, ${selectedEnd});
			field.dispatchEvent(new doc.defaultView.Event('input', { bubbles: true, composed: true }));
			return input.value === ${JSON.stringify(draft)};
		`);
		const unchangedDraft = `
			const input = doc.querySelector('vscode-textarea.input');
			const field = input?.shadowRoot?.querySelector('textarea');
			if (input?.value !== ${JSON.stringify(draft)} || field?.selectionStart !== ${prefix.length}
				|| field.selectionEnd !== ${selectedEnd} || input.shadowRoot.activeElement !== field) return false;
			const menu = doc.querySelector('#composer-completion');
		`;
		await clickControl(workbench, "Add context", '[aria-label="Add context"]', true);
		await waitForChatView("Add context leaves the draft and selection unchanged", `
			${unchangedDraft}
			if (!menu?.checkVisibility()) return false;
			field.dispatchEvent(new doc.defaultView.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true, cancelable: true }));
			return true;
		`);
		await waitForChatView("Escape dismisses Add context and keeps the draft selection", `
			${unchangedDraft}
			return !menu?.checkVisibility();
		`);
		await clickControl(workbench, "reopen Add context", '[aria-label="Add context"]', true);
		await chooseComposerContext("@Problems");
		await workbench.waitForDraft(`${prefix}${selection} @problems${suffix}`);
		await waitForChatView("Problems is staged as context without opening the file picker", `
			const pill = doc.querySelector('.mention-chips .mchip:has([aria-label="Remove @problems"])');
			return pill?.checkVisibility() && pill.querySelector('.draft-context-label')?.textContent === 'Problems'
				&& !doc.querySelector('#composer-completion')?.checkVisibility() && !doc.querySelector('.attachments .att-file');
		`);
		await workbench.waitForNativeControl('.quick-input-widget:has(input[placeholder="Search files to attach"]) input', "", false);
	}));

	it("completes a partial composer mention with a file from the workspace", () => withChat(async (_id, cwd) => {
		const filename = `mention-${randomUUID()}.txt`;
		const file = path.join(cwd, filename);
		const partial = `Compare @${filename.slice(0, -4)}`;
		fs.writeFileSync(file, ["Mention target.", ""].join("\n"), { flag: "wx" });
		try {
			await waitForChatView("composer accepts the partial file mention", `
				const input = doc.querySelector('vscode-textarea.input');
				const textarea = input?.shadowRoot?.querySelector('textarea');
				if (!input?.checkVisibility() || !textarea || textarea.disabled) return false;
				const text = ${JSON.stringify(partial)};
				textarea.focus();
				textarea.value = text;
				textarea.setSelectionRange(text.length, text.length);
				textarea.dispatchEvent(new doc.defaultView.Event('input', { bubbles: true, composed: true }));
				return input.value === text;
			`);
			await waitForChatView("select the matching workspace file from composer suggestions", `
				const option = [...doc.querySelectorAll('#composer-completion [role="option"]')].find(item =>
					item.checkVisibility() && item.querySelector('.plabel')?.textContent === ${JSON.stringify(`@${filename}`)});
				if (!option) return false;
				option.dispatchEvent(new doc.defaultView.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
				return true;
			`);
			await workbench.waitForDraft(`Compare @${filename} `);
		} finally {
			fs.rmSync(file);
		}
	}));

	it("opens a resolved transcript path at its specified line and column", () => withChat(async (_id, cwd) => {
		const filename = `transcript-${randomUUID()}.txt`;
		const file = path.join(cwd, filename);
		const reference = `${filename}:2:4`;
		const missing = `missing-${filename}`;
		const created = path.join(cwd, missing);
		const anchor = `${missing}#L2`;
		fs.writeFileSync(file, ["First line", "Target line", ""].join("\n"), { flag: "wx" });
		try {
			await workbench.sendComposerMessage(`Open ${reference} or ${missing}`);
			await waitForChatView("resolved user-message path opens the workspace file", `
				const bubble = [...doc.querySelectorAll('.msg.user .bubble')].find(item => item.textContent.includes(${JSON.stringify(missing)}));
				const links = [...bubble?.querySelectorAll('[role="link"]') ?? []];
				const link = links.find(item => item.textContent === ${JSON.stringify(reference)});
				if (!link?.checkVisibility() || links.some(item => item.textContent === ${JSON.stringify(missing)})) return false;
				link.click();
				return true;
			`);
			await waitFor("the selected transcript link positions the editor at 2:4", () => {
				const editor = vscode.window.activeTextEditor;
				return editor?.document.uri.fsPath === file && editor.selection.active.isEqual(new vscode.Position(1, 3));
			});
			fs.writeFileSync(created, ["First line", "Newly created target", ""].join("\n"), { flag: "wx" });
			await workbench.sendComposerMessage(`Now open \`${anchor}\``);
			await waitForChatView("fresh transcript citation rechecks the new file and exposes its whole anchor", `
				const links = [...doc.querySelectorAll('.msg.user .bubble [role="link"]')];
				const link = links.find(item => item.textContent === ${JSON.stringify(anchor)});
				if (!link?.checkVisibility() || links.some(item => item.textContent === ${JSON.stringify(missing)})) return false;
				link.focus();
				return doc.activeElement === link && !link.dispatchEvent(new doc.defaultView.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
			`);
			await waitFor("the rechecked citation selects line 2 in the newly created file", () => {
				const editor = vscode.window.activeTextEditor;
				return editor?.document.uri.fsPath === created && editor.selection.isEmpty && editor.selection.active.isEqual(new vscode.Position(1, 0));
			});
		} finally {
			const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab =>
				tab.input instanceof vscode.TabInputText && [file, created].includes(tab.input.uri.fsPath));
			await vscode.window.tabGroups.close(tabs);
			fs.rmSync(file);
			fs.rmSync(created, { force: true });
		}
	}));

	it("requires consent before chat composer sharing reaches fake OMP", async () => {
		const configuration = vscode.workspace.getConfiguration("ompPilot.chat");
		const previous = configuration.inspect<unknown[]>("snippets")?.globalValue;
		const snippet = "/share:from-snippet";
		try {
			await configuration.update("snippets", [{ name: "publish-fixture", prompt: snippet }], global);
			await withChat(async id => {
				const pid = readMeta(id)?.ompPid;
				assert.ok(pid);
				const log = env("FAKE_OMP_LOG");
				const start = fs.statSync(log).size;
				const requests = () => fs.readFileSync(log).subarray(start).toString("utf8").split("\n").filter(Boolean).flatMap(line => {
					const { pid: commandPid, kind, cmd } = JSON.parse(line) as { pid: number; kind: string; cmd?: { type: string; message?: string } };
					if (commandPid !== pid || kind !== "cmd" || !cmd || cmd.message === `/${POLICY_SYNC_COMMAND}`) return [];
					return cmd.type === "prompt" || cmd.type === "abort_and_prompt" ? [{ type: cmd.type, message: cmd.message }] : [];
				});
				const dialogButtons = ".monaco-dialog-box .monaco-button";
				const publish = "Publish with OMP";
				const title = "Publish this conversation outside this machine?";
				const expected: { type: "prompt"; message: string }[] = [];
				for (const [draft, forwarded] of [
					["/share", "/share"],
					["/share \tignored", "/share \tignored"],
					["/share:ignored", "/share:ignored"],
					["/p:publish-fixture extra text", `${snippet}\n\nextra text`],
				] as const) {
					await workbench.sendComposerMessage(draft);
					await workbench.waitForNativeControl(dialogButtons, publish);
					assert.deepEqual(requests(), expected, `before deciding on ${draft}`);
					await workbench.confirm("Cancel", title);
					await workbench.activateChatControl('vscode-button.send-options[aria-expanded="false"]:not([disabled])', "Send options");
					await waitForChatView("cancelled share leaves the draft ready to submit again", `
						const input = doc.querySelector('vscode-textarea.input');
						const send = doc.querySelector('#busy-send-chooser vscode-button.send-draft');
						return input?.value === ${JSON.stringify(draft)} && !!send?.checkVisibility() && !send.disabled;
					`);
					assert.deepEqual(requests(), expected, `after cancelling ${draft}`);

					await workbench.sendComposerMessage();
					await workbench.waitForNativeControl(dialogButtons, publish);
					assert.deepEqual(requests(), expected, `before approving ${draft}`);
					await workbench.confirm(publish, title);
					await workbench.waitForDraft("");
					expected.push({ type: "prompt", message: forwarded });
					assert.deepEqual(requests(), expected, `after approving ${draft}`);
				}

				for (const ordinary of ["/advisor status", "/shareable"]) {
					await workbench.sendComposerMessage(ordinary);
					await workbench.waitForDraft("");
					expected.push({ type: "prompt", message: ordinary });
					assert.deepEqual(requests(), expected);
				}
			});
		} finally {
			await configuration.update("snippets", previous, global);
		}
	});

	for (const [menu, command] of [["Advisor…", "advisor"], ["Skillful…", "skillful"]] as const) {
		it(`runs the On, Off, and Status actions from ${menu}`, () => withChat(async id => {
			const pid = readMeta(id)?.ompPid;
			assert.ok(pid);
			const log = env("FAKE_OMP_LOG");
			const start = fs.statSync(log).size;
			const requests = () => fs.readFileSync(log).subarray(start).toString("utf8").trimEnd().split("\n").filter(Boolean).flatMap(line => {
				const entry = JSON.parse(line) as { pid: number; kind: string; cmd?: { type: string; message?: string } };
				return entry.pid === pid && entry.kind === "cmd" && entry.cmd?.type === "prompt" ? [entry.cmd.message] : [];
			});
			const choices = [["On", "on"], ["Off", "off"], ["Status", "status"]] as const;
			for (const [label, action] of choices) {
				await workbench.chooseChatSessionAction(menu);
				await waitForChatView(`select ${label} from ${menu}`, `
					const items = doc.querySelectorAll('.session-menu [role="menuitem"]');
					const choice = [...items].find(item => item.textContent === ${JSON.stringify(label)});
					if (!choice?.checkVisibility()) return false;
					choice.click();
					return true;
				`);
				await waitFor(`selected OMP process receives /${command} ${action}`, () => requests().includes(`/${command} ${action}`));
			}
			assert.deepEqual(requests(), choices.map(([, action]) => `/${command} ${action}`));
			await waitForChatView(`shows output from /${command}`, `
				return [...doc.querySelectorAll('.command-output')].some(output =>
					output.textContent.includes(${JSON.stringify(`fake /${command}:`)}));
			`);
		}));
	}

	for (const [action, keepTarget] of [["Edit & resend from here", false], ["Fork:", true], ["Restore Checkpoint:", false]] as const) {
		const edit = action === "Edit & resend from here";
		const workflow = it(`applies ${action} to the selected earlier prompt${edit ? " after stop and resume" : ", not the latest one"}`, () => withChat(async id => {
			const before = "Keep this earlier turn";
			const target = "Select this middle turn";
			const after = "Remove this later turn";
			for (const text of [before, target, after]) {
				await workbench.sendComposerMessage(`echo ${text}`);
				await workbench.waitForRestoredAssistant(text);
				await workbench.waitForRootActivity("ready");
			}
			const original = readMeta(id)?.ompSessionFile;
			assert.ok(original);
			const originalPrompts = [before, target, after].map(text => `echo ${text}`);
			function waitForVisiblePrompts(what: string, expected: string[], stopped = false): Promise<void> {
				return waitForChatView(what, `
					const prompts = [...doc.querySelectorAll('.msg.user .bubble')]
						.filter(bubble => bubble.checkVisibility()).map(bubble => bubble.textContent.trim());
					return doc.querySelector('vscode-textarea.input')?.disabled === ${stopped}
						&& JSON.stringify(prompts) === ${JSON.stringify(JSON.stringify(expected))};
				`);
			}
			if (edit) {
				await workbench.chooseChatSessionAction("Stop session");
				const tab = await waitFor("the original host has exited and its stopped chat editor is active", () => {
					const meta = readMeta(id);
					const active = vscode.window.tabGroups.activeTabGroup.activeTab;
					return meta?.status === "stopped" && hostPids(id).length === 0 && active?.input instanceof vscode.TabInputWebview
						&& active.input.viewType.endsWith("ompPilot.chat") && active.label === meta.title ? active : undefined;
				});
				// The transition to the stopped view dismisses any open session menu.
				await waitForChatView("the stopped chat offers Resume", `
					return [...doc.querySelectorAll('.banner vscode-button')].some(button => button.checkVisibility() && button.textContent === 'Resume');
				`);
				await workbench.chooseChatSessionAction("Close session", async () => {
					await waitFor("the original stopped chat tab closed", () => vscode.window.tabGroups.all.every(group => !group.tabs.includes(tab)));
				});
				// Reopen while stopped so the webview reads the saved journal before seeing live history.
				await vscode.commands.executeCommand("ompPilot.openInEditor", id);
				await waitForVisiblePrompts("read-only journal shows all three prompts", originalPrompts, true);
				await workbench.activateChatControl(".banner vscode-button", "Resume");
				assert.equal((await waitForFixtureHost(id)).ompSessionFile, original);
				await workbench.waitForRootActivity("ready");
				await waitForVisiblePrompts("resumed transcript shows each saved prompt once", originalPrompts);
			}
			function prompts(file: string): string[] {
				return fs.readFileSync(file, "utf8").trimEnd().split("\n").flatMap(line => {
					const { message } = JSON.parse(line) as { message?: { role: string; content: { text?: string }[] } };
					return message?.role === "user" ? message.content.flatMap(part => part.text ?? []) : [];
				});
			}
			await waitForChatView(`activate ${action} on the middle user prompt`, `
				const row = [...doc.querySelectorAll('.msg.user')].find(row => row.querySelector('.bubble')?.textContent.includes(${JSON.stringify(target)}));
				const button = row?.querySelector(${JSON.stringify(`[aria-label^=${JSON.stringify(action)}]`)});
				if (!button?.checkVisibility() || button.disabled) return false;
				button.click();
				return true;
			`);
			if (action === "Restore Checkpoint:") await workbench.confirm("Restore", "Restore the checkpoint before this prompt?");
			const branched = await waitFor("the selected prompt creates a different transcript", () => {
				const file = readMeta(id)?.ompSessionFile;
				return file && file !== original && fs.existsSync(file) ? file : undefined;
			});
			assert.deepEqual(prompts(branched), (keepTarget ? [before, target] : [before]).map(text => `echo ${text}`));
			assert.deepEqual(prompts(original), originalPrompts);
			await workbench.waitForRestoredAssistant(before);
			await workbench.waitForDraft(keepTarget ? "" : `echo ${target}`);
			if (edit) {
				const replacement = "Edited middle turn";
				const expected = [`echo ${before}`, `echo ${replacement}`];
				await workbench.sendComposerMessage(`echo ${replacement}`);
				await workbench.waitForRestoredAssistant(replacement);
				await workbench.waitForRootActivity("ready");
				await workbench.waitForDraft("");
				assert.deepEqual(prompts(branched), expected);
				assert.deepEqual(prompts(original), originalPrompts);
				await waitForVisiblePrompts("edited branch shows only the retained and replacement prompts, once each", expected);
			}
			if (action !== "Restore Checkpoint:") return;
			await workbench.waitForRootActivity("ready");
			await clickControl(workbench, "redo from the header chip", 'vscode-button.chip-btn[title^="Bring back what the last checkpoint restore removed"]', true);
			await waitFor("redo from the chip switches to the original transcript", () => readMeta(id)?.ompSessionFile === original);
			await workbench.waitForRestoredAssistant(after);
			await workbench.waitForDraft("");
			await workbench.waitForRootActivity("ready");
			await workbench.chooseChatSessionAction("Restore Last Checkpoint…");
			await workbench.confirm("Restore", "Undo the last turn?");
			await workbench.waitForDraft(`echo ${after}`);
			await waitFor("restore last keeps the middle turn in the new transcript", () => {
				const file = readMeta(id)?.ompSessionFile;
				return file && file !== original && file !== branched && fs.existsSync(file) && prompts(file).length === 2 && prompts(file).at(-1) === `echo ${target}`;
			});
			await workbench.waitForRootActivity("ready");
			await workbench.chooseChatSessionAction("Redo Checkpoint");
			await waitFor("redo from the menu switches to the original transcript", () => readMeta(id)?.ompSessionFile === original);
			await workbench.waitForRestoredAssistant(after);
			await workbench.waitForDraft("");
		}));
		if (edit) workflow.timeout(180_000);
	}

	it("starts, mutes, unmutes, and ends fixture voice from the chat controls", () => withChat(async id => {
		const meta = readMeta(id);
		assert.ok(meta);
		const { client } = await HostClient.connect(meta.socket, "e2e-voice-keyboard");
		const start = '[aria-label="Start voice mode"]';
		const mute = '.voicebar [title="Mute or unmute the microphone"]';
		const end = '.voicebar [title="End voice mode"]';
		async function activateAfterUpdates(selector: string, label: string, turn: number): Promise<void> {
			const button = `doc.querySelector(${JSON.stringify(selector)})`;
			await waitForChatView(`focus ${label} before the voice updates`, `
				const button = ${button};
				if (!button?.checkVisibility()) return false;
				button.focus();
				return doc.hasFocus() && doc.activeElement === button;
			`);
			client.send({ t: "rpc", cmd: { type: "test_emit", id: `voice-phase-${turn}`, frames: [{ type: "live_phase", phase: "speaking" }] } });
			await waitForChatView(`${label} retains keyboard focus during the new voice phase`, `
				return doc.querySelector('.voicebar .vb-phase')?.textContent === 'Speaking'
					&& doc.hasFocus() && doc.activeElement === ${button};
			`);
			const text = `Unfinished voice input ${turn}`;
			client.send({ t: "rpc", cmd: { type: "test_emit", id: `voice-partial-${turn}`, frames: [
				{ type: "live_transcript", role: "user", turn, text, final: false },
			] } });
			await waitForChatView(`${label} retains keyboard focus while the partial transcript is rendered`, `
				return doc.querySelector('.voicebar .vb-text')?.textContent.includes(${JSON.stringify(text)})
					&& doc.hasFocus() && doc.activeElement === ${button};
			`);
			await workbench.pressActivationKey("Enter");
		}
		try {
			client.send({ t: "trace", enabled: true });
			await clickControl(workbench, "Start voice mode", start, true);
			await waitForChatView("both spoken turns are rendered and the fixture is listening again", `
				const voice = doc.querySelector('.voicebar');
				return voice?.checkVisibility() && voice.querySelector('.vb-phase')?.textContent === 'Listening' &&
					voice.textContent.includes('fake spoken words') && voice.textContent.includes('fake spoken reply');
			`);
			await activateAfterUpdates(mute, "Mute", 2);
			await waitForChatView("OMP acknowledges Mute and the renamed Unmute button keeps focus", `
				const button = doc.querySelector(${JSON.stringify(mute)});
				return button?.textContent === 'Unmute' && doc.hasFocus() && doc.activeElement === button;
			`);
			await workbench.pressActivationKey("Enter");
			await waitForChatView("OMP acknowledges Unmute", `return doc.querySelector(${JSON.stringify(mute)})?.textContent === 'Mute';`);
			await activateAfterUpdates(end, "End", 3);
			await waitForChatView("ending voice retains the spoken turns and returns focus to Start voice mode", `
				const entry = doc.querySelector('.transcript .pilot-voice[data-status="completed"]');
				return !doc.querySelector('.voicebar')?.checkVisibility() && entry?.textContent.includes('fake spoken reply')
					&& doc.hasFocus() && doc.activeElement === doc.querySelector(${JSON.stringify(start)});
			`);
			client.send({ t: "rpc", cmd: { type: "get_state", id: "after-voice-keyboard" } });
			await client.next("OMP processes the voice controls", message =>
				message.t === "response" && message.res.id === "after-voice-keyboard" && message.res.success === true, 5_000);
			const activations = client.received.flatMap(message => message.t === "trace" && message.direction === "send"
				&& (message.frame.type === "live_mute" || message.frame.type === "live_stop") ? [message.frame.type] : []);
			assert.deepEqual(activations, ["live_mute", "live_mute", "live_stop"]);
		} finally {
			client.close();
		}
	}));

	for (const mode of ["alsa-with-end", "alsa-without-end"]) {
		it(`retains one microphone startup error and allows retry (${mode})`, () => withChat(async (_id, cwd) => {
			const mic = '[aria-label="Start voice mode"]';
			const mute = '.voicebar [title="Mute or unmute the microphone"]';
			const end = '.voicebar [title="End voice mode"]';
			const failures = '.transcript :is(.pilot-voice[data-status="error"], .notice.error)';
			const alsaError = "ALSA: cannot open default audio device";
			const trigger = path.join(cwd, ".fake-omp-live-failure");
			fs.writeFileSync(trigger, [mode, ""].join("\n"), { flag: "wx" });
			try {
				await clickControl(workbench, "Start voice mode", mic, true);
				await waitForChatView("one retained ALSA error and idle voice controls", `
					const matches = doc.querySelectorAll(${JSON.stringify(failures)});
					const [record] = matches;
					const mic = doc.querySelector(${JSON.stringify(mic)});
					if (matches.length !== 1 || !record.matches('.pilot-voice[data-status="error"]') ||
						!mic?.checkVisibility() || mic.disabled || mic.classList.contains('active') ||
						doc.querySelector('.voicebar')?.checkVisibility() ||
						doc.querySelector('${mute}, ${end}')) return false;
					if (!record.open) record.querySelector('summary').click();
					const error = record.querySelector('.record-error');
					return error?.checkVisibility() && error.textContent.includes(${JSON.stringify(alsaError)}) &&
						error.textContent.includes('Check that an audio input device is available where OMP is running, then retry.');
				`);
				await clickControl(workbench, "Retry voice mode", mic, true);
				await waitForChatView("retry starts a normal voice session", `
					const voice = doc.querySelector('.voicebar');
					return voice?.checkVisibility() && voice.querySelector('.vb-phase')?.textContent === 'Listening' &&
						doc.querySelector('${mute}')?.checkVisibility() && doc.querySelector('${end}')?.checkVisibility() &&
						voice.textContent.includes('fake spoken reply');
				`);
				await clickControl(workbench, "End retried voice session", end, true);
				await waitForChatView("normal end leaves only the original ALSA error", `
					const matches = doc.querySelectorAll(${JSON.stringify(failures)});
					return !doc.querySelector('.voicebar')?.checkVisibility() && matches.length === 1 &&
						matches[0].querySelector('.record-error')?.textContent.includes(${JSON.stringify(alsaError)}) &&
						[...doc.querySelectorAll('.transcript .pilot-voice[data-status="completed"]')]
							.some(row => row.textContent.includes('fake spoken reply'));
				`);
			} finally {
				fs.rmSync(trigger, { force: true });
			}
		}));
	}

	describe("Sessions Board", () => {
		const fixtureIds: string[] = [];
		let fixtureLaneId: string | undefined;
		const moreSlots = 'button[aria-label="More concurrent tasks"]';
		const fewerSlots = 'button[aria-label="Fewer concurrent tasks"]';

		async function withScheduler(run: () => Promise<void>): Promise<void> {
			const file = schedulerPath();
			const original = fs.existsSync(file) ? readScheduler() : undefined;
			try {
				writeScheduler({ maxConcurrent: 2 });
				await run();
			} finally {
				if (original) writeScheduler(original);
				else fs.rmSync(file, { force: true });
			}
		}

		function capacityIs(max: number): string {
			const limit = max === 0 ? "∞" : String(max);
			const pattern = JSON.stringify(`^Running \\d+ / ${limit}$`);
			return `(() => {
				const panel = doc.querySelector(${JSON.stringify(board)});
				const toolbar = panel?.parentElement?.querySelector('header.bar');
				return new RegExp(${pattern}).test(toolbar?.querySelector('.slots-value')?.textContent);
			})()`;
		}

		function expectCapacity(max: number): Promise<void> {
			return workbench.waitForWebview(`capacity ${max} with scheduler controls`, `
				const panel = doc.querySelector(${JSON.stringify(board)});
				const toolbar = panel?.parentElement?.querySelector('header.bar');
				const more = toolbar?.querySelector(${JSON.stringify(moreSlots)});
				const fewer = toolbar?.querySelector(${JSON.stringify(fewerSlots)});
				return ${capacityIs(max)} && more?.checkVisibility() && fewer?.checkVisibility()
					&& more.disabled === ${max === 0 || max >= MAX_CONCURRENT}
					&& fewer.disabled === ${max === 1};
			`);
		}


		function stoppedSession(title: string, cwd = workspace): string {
			const id = randomUUID();
			fixtureIds.push(id);
			const dir = sessionDir(id);
			const now = Date.now();
			const meta: SessionMeta = {
				id, title, cwd, status: "stopped", pid: 0, socket: path.join(dir, "s.sock"),
				createdAt: now, updatedAt: now, changedFiles: 0,
			};
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(meta));
			return id;
		}

		async function openLaneMenu(title: string, action: string): Promise<void> {
			await workbench.waitForWebview(`open the actions for lane ${title}`, `
				const header = [...doc.querySelectorAll('${board} .col-head')].find(el => el.querySelector('.col-title')?.textContent === ${JSON.stringify(title)});
				const control = header?.querySelector('button[aria-label="Lane actions"]');
				if (!control?.checkVisibility()) return false;
				control.click();
				return true;
			`);
			await clickControl(workbench, action, `[role="menuitem"][aria-label=${JSON.stringify(action)}]`);
		}

		function confirmLaneDeletion(action: "Delete Lane" | "Cancel", name: string, count: number): Promise<void> {
			const assignments = `${count} session${count === 1 ? "" : "s"} will lose this lane assignment.`;
			return workbench.confirm(action, `Delete lane “${name}”?`, assignments, "The sessions themselves will be kept.");
		}

		async function cleanupBoard(): Promise<void> {
			try {
				await vscode.window.tabGroups.close(webviewTabs("OMP Pilot"));
			} finally {
				const ids = fixtureIds.splice(0);
				const laneId = fixtureLaneId;
				fixtureLaneId = undefined;
				const store = new OrganizeStore();
				if (ids.some(id => id in store.data.sessions) || store.data.lanes.some(lane => lane.id === laneId)) {
					store.update(data => {
						for (const id of ids) delete data.sessions[id];
						data.lanes = data.lanes.filter(lane => lane.id !== laneId);
					});
				}
				for (const id of ids) fs.rmSync(sessionDir(id), { recursive: true, force: true });
				await vscode.commands.executeCommand("ompPilot.refresh");
			}
		}

		beforeEach(() => {
			cleanupBoardCase = cleanupBoard;
		});

		for (const [source, route] of [["Command Palette", "palette"], ["Command Center", "center-shortcut"]] as const) {
			it(`opens the Sessions Board with the current session from the ${source}`, async () => {
				const title = `Board fixture from ${source}`;
				const id = stoppedSession(title);
				await vscode.commands.executeCommand("ompPilot.refresh");
				await workbench.choosePilotCommand("Open Sessions Board", route);
				await workbench.waitForWebview("board shows the fixture session card", `
					const card = doc.querySelector(${JSON.stringify(`${board} .card[data-id="${id}"]`)});
					return card?.checkVisibility() && card.textContent.includes(${JSON.stringify(title)});
				`);
				assert.equal(readMeta(id)?.status, "stopped");
			});
		}

		it("maximizes and restores the native Board editor group without moving any tab", async () => {
			const dir = fs.mkdtempSync(path.join(workspace, "board-editor-groups-"));
			const files = ["left.txt", "right.txt"].map(name => vscode.Uri.file(path.join(dir, name)));
			const desktop = await DevTools.connect();
			try {
				for (const file of files) fs.writeFileSync(file.fsPath, [file.path, ""].join("\n"));
				await vscode.window.showTextDocument(files[1], { viewColumn: vscode.ViewColumn.Beside, preview: false });
				await vscode.window.showTextDocument(files[0], { viewColumn: vscode.ViewColumn.One, preview: false });
				await vscode.commands.executeCommand("ompPilot.board");
				const boardTab = await waitFor("Board active in the existing right group", () => {
					const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
					return tab?.label === "OMP Pilot" && tab.input instanceof vscode.TabInputWebview
						&& tab.group.viewColumn === vscode.ViewColumn.Two ? tab : undefined;
				});
				const groups = vscode.window.tabGroups.all.map(group => ({ group, column: group.viewColumn, tabs: group.tabs }));
				assert.equal(groups.length, 2);
				const assertUnchangedTabs = () => {
					const current = vscode.window.tabGroups.all;
					assert.equal(current.length, groups.length, "native maximize must not create or remove an editor group");
					for (const { group, column, tabs } of groups) {
						assert.ok(current.includes(group), "the original editor group still exists");
						assert.equal(group.viewColumn, column);
						assert.equal(group.tabs.length, tabs.length);
						for (const [index, tab] of tabs.entries()) assert.equal(group.tabs[index], tab, "each tab remains in its original group and order");
					}
					assert.equal(vscode.window.tabGroups.activeTabGroup.activeTab, boardTab);
				};
				const widths = async () => {
					const reply = await desktop.request<{ result: { value: [number, number] } }>("Runtime.evaluate", {
						expression: `(() => {
							const groups = [...document.querySelectorAll('.part.editor .editor-group-container')];
							const width = group => group?.checkVisibility() ? Math.round(group.getBoundingClientRect().width) : 0;
							return [width(groups.find(group => group.classList.contains('active'))),
								width(groups.find(group => !group.classList.contains('active')))];
						})()`,
						returnByValue: true,
					});
					return reply.result.value;
				};
				const [boardWidth, peerWidth] = await waitFor("both native editor groups visibly split", async () => {
					const size = await widths();
					return size.every(width => width > 0) ? size : undefined;
				});
				const toggle = 'button[aria-label="Toggle full width (maximize editor group)"]';
				await clickControl(workbench, "maximize from the Board toolbar", toggle);
				await waitFor("native Board group fills the editor area and hides its sibling", async () => {
					const [active, sibling] = await widths();
					return sibling === 0 && Math.abs(active - boardWidth - peerWidth) <= 2;
				});
				assertUnchangedTabs();
				await clickControl(workbench, "restore from the same Board toolbar control", toggle);
				await waitFor("original native editor split widths restored", async () => {
					const [active, sibling] = await widths();
					return active === boardWidth && sibling === peerWidth;
				});
				assertUnchangedTabs();
			} finally {
				desktop.close();
				const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab =>
					tab.input instanceof vscode.TabInputText && files.some(file => file.toString() === (tab.input as vscode.TabInputText).uri.toString()),
				);
				try {
					await vscode.window.tabGroups.close(tabs);
				} finally {
					fs.rmSync(dir, { recursive: true, force: true });
				}
			}
		});

		it("retains lane selection, card actions, and toolbar keyboard focus through Board pushes", () => withScheduler(async () => {
			const id = stoppedSession("Board keyboard focus fixture");
			const background = stoppedSession("Board background redraw fixture");
			const backgroundMeta = readMeta(background);
			assert.ok(backgroundMeta);
			const card = `${board} .card[data-id="${id}"]`;
			const archive = `${card} button[aria-label="Archive"]`;
			const archived = 'button[aria-label="Show archived sessions"]';
			let max = 2;
			let revision = 0;
			async function focus(selector: string, before = ""): Promise<void> {
				await workbench.waitForWebview(`focus ${selector}`, `
					const control = doc.querySelector(${JSON.stringify(selector)});
					if (!control?.checkVisibility() || control.disabled) return false;
					control.focus();
					${before}
					return doc.hasFocus() && doc.activeElement === control;
				`);
			}
			async function expectFocusAfterBothPushes(selector: string, state = "true"): Promise<void> {
				const focused = `const control = doc.querySelector(${JSON.stringify(selector)});
					if (!control?.checkVisibility() || control.disabled || !doc.hasFocus() || doc.activeElement !== control || !(${state})) return false;`;
				const title = `Board background redraw ${++revision}`;
				fs.writeFileSync(path.join(sessionDir(background), "meta.json"), JSON.stringify({ ...backgroundMeta, title }));
				await workbench.waitForWebview(`${selector} retains focus after the new session title renders`, `
					${focused}
					return doc.querySelector(${JSON.stringify(`${board} .card[data-id="${background}"] .title`)})?.textContent === ${JSON.stringify(title)};
				`);
				max = max === 2 ? 3 : 2;
				writeScheduler({ maxConcurrent: max });
				await workbench.waitForWebview(`${selector} retains focus after capacity changes to ${max}`, `
					${focused}
					return ${capacityIs(max)};
				`);
			}

			await vscode.commands.executeCommand("ompPilot.refresh");
			await vscode.commands.executeCommand("ompPilot.board");
			await expectCapacity(max);
			await clickControl(workbench, "Lanes mode", 'button[role="tab"][aria-label="Columns by lanes"]');
			await clickControl(workbench, "Add lane button", `${board} button[aria-label="Add lane"]`);
			const name = `Keyboard lane ${randomUUID().slice(0, 8)}`;
			const laneInput = `${board} input[placeholder="Lane name"]`;
			await workbench.insertText(name);
			await focus(laneInput, "control.setSelectionRange(2, 7, 'backward');");
			await expectFocusAfterBothPushes(laneInput, `control.value === ${JSON.stringify(name)} && control.selectionStart === 2
				&& control.selectionEnd === 7 && control.selectionDirection === 'backward'`);
			await workbench.pressActivationKey("Enter");
			fixtureLaneId = await waitFor("Enter saves the draft lane", () => new OrganizeStore().lanes().find(lane => lane.name === name)?.id);

			await focus(archived);
			await workbench.pressActivationKey("Enter");
			await expectFocusAfterBothPushes(archived, "control.getAttribute('aria-pressed') === 'true'");
			assert.equal(vscode.window.tabGroups.activeTabGroup.activeTab?.label, "OMP Pilot", "CDP Tab must target the visible Board workspace");
			const desktop = await DevTools.connect();
			try {
				for (const type of ["rawKeyDown", "keyUp"]) {
					await desktop.request("Input.dispatchKeyEvent", { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
				}
			} finally {
				desktop.close();
			}
			await workbench.waitForWebview("Tab advances from Archived to Swimlanes", `
				return doc.hasFocus() && doc.activeElement?.matches('button[aria-label="One row per project"]') === true;
			`);

			await focus(card);
			await workbench.pressActivationKey("Space");
			await focus(archive);
			await expectFocusAfterBothPushes(archive, "control.closest('.card').classList.contains('selected') && doc.querySelector('.bulk-count')?.textContent === '1 selected'");
			await workbench.pressActivationKey("Enter");
			await waitFor("the retained Archive action archives the selected card", () => new OrganizeStore().session(id).archived === true);
			assert.notEqual(new OrganizeStore().session(background).archived, true);

			for (const [control, delta] of [[moreSlots, 1], [fewerSlots, -1]] as const) {
				await focus(control);
				await expectFocusAfterBothPushes(control);
				await workbench.pressActivationKey("Enter");
				max += delta;
				await expectCapacity(max);
			}
			await focus(".slots-value");
			await expectFocusAfterBothPushes(".slots-value");
			await workbench.pressActivationKey("Enter");
			const limitPicker = "Max concurrent queued tasks (0 = unlimited)";
			const nextMax = max + 1;
			await workbench.quickInput(limitPicker, { text: String(nextMax), accept: false });
			const nativeWorkbench = await DevTools.connect();
			try {
				const pickerState = async () => {
					const reply = await nativeWorkbench.request<{ result: { value: { focused: boolean; value: string; start: number | null; end: number | null } | null } }>("Runtime.evaluate", {
						expression: `(() => {
							const input = [...document.querySelectorAll('.quick-input-widget input')].find(input => input.checkVisibility());
						return input ? { focused: document.activeElement === input, value: input.value, start: input.selectionStart, end: input.selectionEnd } : null;
						})()`,
						returnByValue: true,
					});
					return reply.result.value;
				};
				const before = await waitFor("native capacity input retains the entered limit", async () => {
					const state = await pickerState();
					return state?.focused && state.value === String(nextMax) ? state : undefined;
				});
				const title = `Board redraw while native capacity input is open ${++revision}`;
				fs.writeFileSync(path.join(sessionDir(background), "meta.json"), JSON.stringify({ ...backgroundMeta, title }));
				await workbench.waitForWebview("Board receives a session push while the native capacity input owns focus", `
					return doc.querySelector(${JSON.stringify(`${board} .card[data-id="${background}"] .title`)})?.textContent === ${JSON.stringify(title)};
				`);
				assert.deepEqual(await pickerState(), before, "Board redraw must not steal native input focus, text, or selection");
				await workbench.quickInput(limitPicker, { key: "Enter" });
				max = nextMax;
				await expectCapacity(max);
			} finally {
				nativeWorkbench.close();
			}

			const newSession = 'button[aria-label="New session"]';
			await focus(newSession);
			await expectFocusAfterBothPushes(newSession);
			const previous = new Set(sessionIds());
			const previousTabs = new Set(vscode.window.tabGroups.all.flatMap(group => group.tabs));
			const launched = () => sessionIds().filter(id => !previous.has(id)).map(readMeta).find(meta => meta?.cwd === workspace);
			try {
				await workbench.pressActivationKey("Enter");
				await waitFor("New opens its own live session from the retained keyboard focus", () => {
					const meta = launched();
					return meta?.status === "idle" && meta.ompPid ? meta : undefined;
				});
			} finally {
				const meta = launched();
				if (meta && meta.status !== "stopped") await sendToHost(meta, { t: "stop" });
				if (meta) {
					fixtureIds.push(meta.id);
					await waitFor("Board New fixture host exited", () => hostPids(meta.id).length === 0, 15_000);
				}
				const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab => !previousTabs.has(tab) && tab.input instanceof vscode.TabInputWebview);
				if (tabs.length) await vscode.window.tabGroups.close(tabs);
			}
		}));

		it("shows scheduler failure, then restores capacity without restarting the failed queue", () => withScheduler(() => withChat(async id => {
			const meta = readMeta(id);
			assert.ok(meta);
			const { client } = await HostClient.connect(meta.socket, "e2e-board-scheduler-failure");
			const error = "Queue paused: scheduler error";
			const task = "echo board-scheduler-repaired";
			try {
				await vscode.commands.executeCommand("ompPilot.board");
				await expectCapacity(2);
				fs.writeFileSync(schedulerPath(), ["{broken", ""].join("\n"));
				await workbench.waitForWebview("scheduler error and its repair detail replace the capacity controls", `
					const panel = doc.querySelector(${JSON.stringify(board)});
					const toolbar = panel?.parentElement?.querySelector('header.bar');
					const warning = [...(toolbar?.querySelectorAll('*') ?? [])].find(element => element.textContent === ${JSON.stringify(error)});
					return warning?.checkVisibility() && toolbar?.textContent.includes('Cannot read scheduler configuration')
						&& !toolbar.querySelector('.slots-value, ' + ${JSON.stringify(moreSlots)} + ', ' + ${JSON.stringify(fewerSlots)});
				`);
				client.send({ t: "queue", ops: [{ op: "add", title: task }, { op: "run" }] });
				const blocked = await waitFor("live queue reports scheduler failure without starting its pending task", () => {
					if (!readMeta(id)?.queueError?.includes("Cannot read scheduler configuration")) return;
					const queue = readQueue(id);
					return queue?.autoRun === false && queue.tasks[0]?.status === "pending" ? queue : undefined;
				});
				assert.equal(blocked.tasks[0].startedAt, undefined);

				writeScheduler({ maxConcurrent: 4 });
				await expectCapacity(4);
				await workbench.waitForWebview("scheduler error disappears once capacity is repaired", `
					const panel = doc.querySelector(${JSON.stringify(board)});
					const toolbar = panel?.parentElement?.querySelector('header.bar');
					return !!toolbar && !toolbar.textContent.includes(${JSON.stringify(error)});
				`);
				assert.deepEqual(readQueue(id), blocked, "repairing scheduler configuration must not start a failed queue");
				assert.match(readMeta(id)?.queueError ?? "", /explicitly restart the queue/);
				client.send({ t: "queue", ops: [{ op: "run" }] });
				const done = await waitFor("the task runs only after an explicit queue restart", () => {
					const current = readQueue(id)?.tasks[0];
					return current?.status === "done" ? current : undefined;
				});
				assert.equal(done.id, blocked.tasks[0].id);
				assert.equal(done.summary, "board-scheduler-repaired");
			} finally {
				client.close();
			}
		})));

		it("archives only the selected session through its card action", async () => {
			const selectedId = stoppedSession("Board archive fixture");
			const comparisonId = stoppedSession("Board comparison fixture");
			const selected = JSON.stringify(`${board} .card[data-id="${selectedId}"]`);
			const comparison = JSON.stringify(`${board} .card[data-id="${comparisonId}"]`);
			await vscode.commands.executeCommand("ompPilot.refresh");
			await workbench.chooseViewAction("Sessions", "Open Sessions Board");
			await workbench.waitForWebview("two unselected fixture cards in the Sessions Board", `
				const card = doc.querySelector(${selected});
				const other = doc.querySelector(${comparison});
				if (!card?.checkVisibility() || !other?.checkVisibility() || card.getAttribute('aria-label')?.endsWith(', selected') || other.getAttribute('aria-label')?.endsWith(', selected')) return false;
				card.scrollIntoView({ block: 'nearest', inline: 'nearest' });
				card.dispatchEvent(new doc.defaultView.MouseEvent('click', { bubbles: true, ctrlKey: true }));
				return true;
			`);
			await workbench.waitForWebview("Archive action on the selected fixture card", `
				const card = doc.querySelector(${selected});
				if (!card?.getAttribute('aria-label')?.endsWith(', selected') || doc.querySelector(${comparison})?.getAttribute('aria-label')?.endsWith(', selected')) return false;
				card.focus(); // The card reveals its controls on focus as well as on hover.
				const archive = card.querySelector('button[aria-label="Archive"]');
				if (!archive?.checkVisibility()) return false;
				archive.click();
				return true;
			`);
			const persisted = await waitFor(`archived state persisted for ${selectedId}`, () => {
				const { sessions } = new OrganizeStore().data;
				return sessions[selectedId]?.archived === true ? sessions : undefined;
			});
			assert.notEqual(persisted[comparisonId]?.archived, true);
			assert.equal(await vscode.window.tabGroups.close(webviewTabs("OMP Pilot")), true);
			await vscode.commands.executeCommand("ompPilot.board");
			await workbench.waitForWebview("archived card hidden after reopening the board while the comparison remains visible", `
				return !doc.querySelector(${selected}) && doc.querySelector(${comparison})?.checkVisibility() === true;
			`);
		});

		it("creates, renames, and deletes a board lane and moves its assigned session", async () => {
			const title = "Board lane assignment fixture";
			const id = stoppedSession(title);
			await vscode.commands.executeCommand("ompPilot.refresh");
			const name = `Webview lane ${randomUUID().slice(0, 8)}`;
			await vscode.commands.executeCommand("ompPilot.board");
			await clickControl(workbench, "Lanes mode", 'button[role="tab"][aria-label="Columns by lanes"]');
			await clickControl(workbench, "Add lane button", `${board} button[aria-label="Add lane"]`);
			await workbench.waitForWebview("inline lane name field", `
				const input = doc.querySelector('${board} input[placeholder="Lane name"]');
				if (!input?.checkVisibility() || doc.activeElement !== input) return false;
				input.value = ${JSON.stringify(name)};
				input.dispatchEvent(new doc.defaultView.Event('input', { bubbles: true }));
				input.dispatchEvent(new doc.defaultView.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
				return true;
			`);
			const lane = await waitFor("new lane persisted in organize.json", () => new OrganizeStore().data.lanes.find(lane => lane.name === name));
			fixtureLaneId = lane.id;
			await workbench.waitForWebview("new lane header rendered in the board", `
				return [...doc.querySelectorAll('${board} .col-head .col-title')].some(header =>
					header.textContent === ${JSON.stringify(name)} && header.checkVisibility());
			`);
			const tree = '.customview-tree [role="tree"][aria-label="Sessions"]';
			const labels = `${tree} [role="treeitem"] .monaco-icon-name-container`;
			await vscode.commands.executeCommand("ompPilot.sessions.focus");
			await workbench.waitForNativeControl(labels, title);
			await workbench.waitForNativeListSettled(tree);
			await workbench.useNativeControl(labels, title, "right");
			await workbench.chooseNativeMenu("Set Board Lane…");
			await workbench.pickByPlaceholder("Board lane", name);
			await waitFor("session assigned to the chosen lane in organize.json", () => new OrganizeStore().session(id).lane === lane.id);
			const assignedCard = `${board} .zone[data-column="lane:${lane.id}"] .card[data-id="${id}"]`;
			await workbench.waitForWebview("the selected session moves into the new board lane", `
				return doc.querySelector(${JSON.stringify(assignedCard)})?.checkVisibility() === true;
			`);
			const renamed = `${name} renamed`;
			await openLaneMenu(name, "Rename…");
			await workbench.waitForWebview("rename the assigned lane", `
				const input = doc.querySelector('${board} input[placeholder="Lane name"]');
				if (!input?.checkVisibility() || doc.activeElement !== input || input.value !== ${JSON.stringify(name)}) return false;
				input.value = ${JSON.stringify(renamed)};
				input.dispatchEvent(new doc.defaultView.Event('input', { bubbles: true }));
				input.dispatchEvent(new doc.defaultView.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
				return true;
			`);
			await waitFor("renamed lane retains the selected session's assignment", () => {
				const store = new OrganizeStore();
				return store.lanes().some(entry => entry.id === lane.id && entry.name === renamed) && store.session(id).lane === lane.id;
			});
			const lanes = new OrganizeStore().lanes();
			const previousLane = lanes[lanes.findIndex(entry => entry.id === lane.id) - 1];
			assert.ok(previousLane);
			async function moveCard(sourceLane: string, targetLane: string, key: string): Promise<void> {
				const card = (laneId: string) => `${board} .zone[data-column="lane:${laneId}"] .card[data-id="${id}"]`;
				await workbench.waitForWebview(`move the assigned card with Alt+${key}`, `
					const card = doc.querySelector(${JSON.stringify(card(sourceLane))});
					if (!card?.checkVisibility()) return false;
					card.focus();
					if (doc.activeElement !== card) return false;
					card.dispatchEvent(new doc.defaultView.KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, altKey: true, bubbles: true }));
					return true;
				`);
				await waitFor("keyboard move saves the destination lane", () => new OrganizeStore().session(id).lane === targetLane);
				await workbench.waitForWebview("card appears in the destination lane", `
					return doc.querySelector(${JSON.stringify(card(targetLane))})?.checkVisibility() === true;
				`);
			}
			await moveCard(lane.id, previousLane.id, "ArrowLeft");
			await moveCard(previousLane.id, lane.id, "ArrowRight");
			await openLaneMenu(renamed, "Delete lane…");
			await confirmLaneDeletion("Delete Lane", renamed, 1);
			await waitFor("deleting the lane clears the session's assignment", () => {
				const store = new OrganizeStore();
				return !store.lanes().some(entry => entry.id === lane.id) && store.session(id).lane === undefined;
			});
			const fallbackCard = `${board} .zone[data-column="lane:${lanes[0].id}"] .card[data-id="${id}"]`;
			await workbench.waitForWebview("the session card remains visible in the first lane after deletion", `
				return !doc.querySelector(${JSON.stringify(`${board} .zone[data-column="lane:${lane.id}"]`)}) && doc.querySelector(${JSON.stringify(fallbackCard)})?.checkVisibility();
			`);
			assert.ok(fs.existsSync(path.join(sessionDir(id), "meta.json")));
		});

		it("cancels deletion of a zero-card lane assigned outside the workspace", async () => {
			const config = vscode.workspace.getConfiguration("ompPilot");
			const previousScope = config.inspect<string>("sessionScope")?.globalValue;
			const externalProject = fs.mkdtempSync(path.join(path.dirname(workspace), "board-project-"));
			try {
				const id = stoppedSession("External board lane assignment fixture", externalProject);
				const name = `External lane ${randomUUID().slice(0, 8)}`;
				const store = new OrganizeStore();
				const lane = store.createLane(name);
				fixtureLaneId = lane.id;
				store.setLane([id], lane.id);
				await config.update("sessionScope", "all", global);
				await vscode.commands.executeCommand("ompPilot.refresh");
				await vscode.commands.executeCommand("ompPilot.board");
				await clickControl(workbench, "Lanes mode", 'button[role="tab"][aria-label="Columns by lanes"]');
				const assignedCard = JSON.stringify(`${board} .zone[data-column="lane:${lane.id}"] .card[data-id="${id}"]`);
				await workbench.waitForWebview("external card visible in the lane with all-session scope", `
					return doc.querySelector(${assignedCard})?.checkVisibility() === true;
				`);
				await config.update("sessionScope", "workspace", global);
				await workbench.waitForWebview("the same lane shows zero cards in workspace scope", `
					const header = [...doc.querySelectorAll('${board} .col-head')].find(el => el.querySelector('.col-title')?.textContent === ${JSON.stringify(name)});
					return header?.checkVisibility() && header.querySelector('.badge')?.textContent === '0' && !doc.querySelector(${assignedCard});
				`);
				await openLaneMenu(name, "Delete lane…");
				await confirmLaneDeletion("Cancel", name, 1);
				await workbench.waitForNativeControl(".monaco-dialog-box .monaco-button", "Delete Lane", false);
				const persisted = new OrganizeStore();
				assert.ok(persisted.lanes().some(entry => entry.id === lane.id));
				assert.equal(persisted.session(id).lane, lane.id);
				assert.ok(readMeta(id));
			} finally {
				fs.rmSync(externalProject, { recursive: true, force: true });
				await config.update("sessionScope", previousScope, global);
			}
		});

		for (const [source, route] of [["Command Palette", "palette"], ["Command Center", "center-shortcut"]] as const) {
			it(`assigns and clears the selected session's board lane from the ${source}`, async () => {
				const title = "Board lane picker fixture";
				const id = stoppedSession(title);
				const other = stoppedSession("Other board lane picker fixture");
				await vscode.commands.executeCommand("ompPilot.refresh");
				await workbench.chooseViewAction("Sessions", "Open Sessions Board");
				await clickControl(workbench, "Lanes mode", 'button[role="tab"][aria-label="Columns by lanes"]');
				const [first, target] = new OrganizeStore().lanes();
				assert.ok(first && target);
				const card = (session: string, lane: string) => JSON.stringify(`${board} .zone[data-column="lane:${lane}"] .card[data-id="${session}"]`);
				async function chooseLane(label: string): Promise<void> {
					await workbench.choosePilotCommand("Set Board Lane…", route);
					const sessionPicker = "Move which session to a board lane?";
					if (source === "Command Center") {
						const focusedPicker = `.quick-input-widget input:focus[placeholder=${JSON.stringify(sessionPicker)}]`;
						await workbench.waitForNativeControl(focusedPicker, "");
						const comparison = readMeta(other);
						assert.ok(comparison);
						const refreshedTitle = `${comparison.title} updated`;
						// Simulate a background session update while the native picker owns focus.
						fs.writeFileSync(path.join(sessionDir(other), "meta.json"), JSON.stringify({ ...comparison, title: refreshedTitle }));
						await workbench.waitForWebview(`comparison card reflects the background update before choosing “${label}”`, `
							const title = doc.querySelector(${card(other, first.id)})?.querySelector('.title');
							return title?.checkVisibility() && title.textContent === ${JSON.stringify(refreshedTitle)};
						`);
						await workbench.waitForNativeControl(focusedPicker, "");
					}
					await workbench.pickByPlaceholder(sessionPicker, title);
					await workbench.pickByPlaceholder("Board lane", label);
				}
				async function expectCards(lane: string): Promise<void> {
					await workbench.waitForWebview("selected card in the expected lane; other card stays in the first lane", `
						return doc.querySelector(${card(id, lane)})?.checkVisibility() && doc.querySelector(${card(other, first.id)})?.checkVisibility();
					`);
				}
				await expectCards(first.id);
				await chooseLane(target.name);
				await waitFor("only the selected session is assigned the new lane", () => {
					const store = new OrganizeStore();
					return store.session(id).lane === target.id && store.session(other).lane === undefined;
				});
				await expectCards(target.id);
				await chooseLane("No Lane");
				await waitFor("neither session has an assigned lane after clearing", () => {
					const store = new OrganizeStore();
					return store.session(id).lane === undefined && store.session(other).lane === undefined;
				});
				await expectCards(first.id);
			});
		}
	});

	for (const source of ["Usage Dashboard", "Sessions toolbar", "Command Palette", "Command Center"] as const) {
		it(`resumes an existing terminal transcript from the ${source}`, async () => {
			const title = "Dashboard terminal fixture";
			const response = "An answer from the dashboard terminal fixture.";
			const transcriptId = randomUUID();
			const now = Date.now();
			const timestamp = new Date(now).toISOString();
			const config = vscode.workspace.getConfiguration("ompPilot");
			const includeTerminal = "dashboard.includeTerminalSessions";
			const originalInclude = config.inspect<boolean>(includeTerminal)?.globalValue;
			const originalWorkspaceInclude = config.inspect<boolean>(includeTerminal)?.workspaceValue;
			const originalArgs = config.inspect<string[]>("extraArgs")?.globalValue;
			const directory = fs.mkdtempSync(path.join(env("HOME"), "dashboard-transcripts-"));
			const file = path.join(directory, `${transcriptId}.jsonl`);
			const resumeButton = JSON.stringify(`button[data-act="resume"][data-key="f:${file}"]`);
			const findTerminalRow = `const row = [...doc.querySelectorAll('#sessions tbody tr')].find(row =>
				row.querySelector('.title')?.textContent === ${JSON.stringify(title)});`;
			const findResumed = () => sessionIds().map(readMeta).find(meta => meta?.ompSessionFile === file);
			let comparisonId: string | undefined;
			try {
				const transcript = [
					{ type: "session", version: 3, id: transcriptId, timestamp, cwd: workspace, title },
					{
						type: "message", id: "00000001", parentId: null, timestamp,
						message: { role: "user", content: [{ type: "text", text: "Show a terminal-only turn." }], timestamp: now },
					},
					{
						type: "message", id: "00000002", parentId: "00000001", timestamp,
						message: {
							role: "assistant", content: [{ type: "text", text: response }], api: "fake", provider: "fake", model: "fake-model",
							usage: { input: 3, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 7, cost: { total: 0.01 } },
							stopReason: "stop", timestamp: now,
						},
					},
				];
				fs.writeFileSync(file, [...transcript.map(line => JSON.stringify(line)), ""].join("\n"));
				await config.update("extraArgs", ["--session-dir", directory], global);
				await config.update(includeTerminal, source === "Usage Dashboard", global);
				if (source !== "Usage Dashboard") {
					const label = "Resume omp Transcript in Background…";
					if (source === "Sessions toolbar") {
						await vscode.commands.executeCommand("ompPilot.sessions.focus");
						await workbench.useNativeControl('.pane-header [aria-label="Sessions actions"] .action-label', label);
					} else await workbench.choosePilotCommand(label, source === "Command Palette" ? "palette" : "center-shortcut");
					await workbench.pickByPlaceholder("Resume an omp transcript in the background", title);
				} else {
					await config.update(includeTerminal, false, workspaceTarget);
					comparisonId = launchHost(fixtureLauncher(), { cwd: workspace, title: "Dashboard comparison host" });
					const comparison = await waitForFixtureHost(comparisonId);
					async function refreshComparison(status: "working" | "stopped", shadowedGlobal: boolean): Promise<void> {
						await waitFor(`comparison host really is ${status}`, () => readMeta(comparison.id)?.status === status);
						await vscode.commands.executeCommand("ompPilot.refresh");
						// A real config event can trigger an immediate collection without touching keyboard focus.
						// Workspace=true still overrides Global, so the existing terminal Resume stays visible.
						await config.update(includeTerminal, shadowedGlobal, global);
						const setting = vscode.workspace.getConfiguration("ompPilot").inspect<boolean>(includeTerminal);
						assert.equal(setting?.workspaceValue, true);
						assert.equal(setting?.globalValue, shadowedGlobal);
					}
					const comparisonButton = JSON.stringify(`button[data-act="open"][data-key="s:${comparison.id}"]`);
					const comparisonRow = `const other = doc.querySelector(${comparisonButton})?.closest('tr');`;
					await vscode.commands.executeCommand("ompPilot.refresh");
					await workbench.chooseViewAction("Sessions", "Usage Dashboard");
					// The initial Workspace value overrides Global. Only that Workspace value may change.
					for (const include of [true, false, true]) {
						await workbench.waitForWebview(`${include ? "enable" : "disable"} Include terminal sessions`, `
							${findTerminalRow}
							const checkbox = doc.querySelector('input#all[type="checkbox"]');
							if (!checkbox?.checkVisibility() || checkbox.checked === ${include} || Boolean(row) === ${include}) return false;
							checkbox.click();
							return true;
						`);
						await waitFor(`Include terminal sessions saved as ${include} in Workspace settings`, () =>
							vscode.workspace.getConfiguration("ompPilot").inspect<boolean>(includeTerminal)?.workspaceValue === include,
						);
						await workbench.waitForWebview(`dashboard checkbox and terminal row reflect ${include}`, `
							${findTerminalRow}
							const checkbox = doc.querySelector('input#all[type="checkbox"]');
							return checkbox?.checkVisibility() && checkbox.checked === ${include}
								&& Boolean(row?.checkVisibility()) === ${include};
						`);
						assert.equal(config.inspect<boolean>(includeTerminal)?.globalValue, true, "Global preference stays unchanged");
					}
					await workbench.waitForWebview("dashboard reads seven tokens from the terminal transcript", `
						${findTerminalRow}
						return row?.cells[5]?.dataset.v === '7';
					`);
					const answer = transcript[2];
					const moreUsage = {
						...answer, id: "00000003", parentId: "00000002",
						message: { ...answer.message, timestamp: now + 1, content: [{ type: "text", text: "Additional usage fixture." }] },
					};
					fs.appendFileSync(file, [JSON.stringify(moreUsage), ""].join("\n"));
					await clickControl(workbench, "Dashboard Refresh", "#refresh");
					await workbench.waitForWebview("manual refresh counts the newly appended turn", `
						${findTerminalRow}
						return row?.cells[4]?.dataset.v === '2' && row.cells[5]?.dataset.v === '14';
					`);
					await workbench.waitForWebview("the comparison row starts idle before opening Search history", `
						${comparisonRow}
						return other?.checkVisibility() && other.querySelector('.badge')?.textContent === 'idle';
					`);
					await clickControl(workbench, "Dashboard Search history", "#search");
					const searchInput = '.quick-input-widget input[placeholder^="Search omp transcripts"]';
					await workbench.useNativeControl(searchInput);
					await workbench.waitForNativeControl(`${searchInput}:focus`, "");
					const { client: comparisonClient } = await HostClient.connect(comparison.socket, "e2e-dashboard-comparison");
					try {
						// Hold the comparison turn at its first chunk until we stop that host below.
						const gate = path.join(directory, "comparison-gate");
						comparisonClient.send({ t: "rpc", cmd: { type: "prompt", id: randomUUID(), message: `benchmark-composer 1 24 ${gate}` } });
						await refreshComparison("working", false);
						await workbench.waitForWebview("the comparison row refreshes while Search history owns focus", `
							${comparisonRow}
							return other?.querySelector('.badge')?.textContent === 'working' && !doc.hasFocus();
						`);
						await workbench.waitForNativeControl(`${searchInput}:focus`, "");
					} finally {
						comparisonClient.close();
					}
					await workbench.dismissNativeOverlay();
					await workbench.waitForWebview("focus the original Resume while the comparison host is working", `
						${findTerminalRow}
						${comparisonRow}
						const resume = row?.querySelector(${resumeButton});
						if (!resume?.checkVisibility() || resume.textContent !== 'Resume' || resume.ariaLabel !== ${JSON.stringify(`Resume ${title}`)}
							|| row.querySelector('.badge')?.textContent !== 'terminal' || other?.querySelector('.badge')?.textContent !== 'working') return false;
						resume.focus();
						return doc.hasFocus() && doc.activeElement === resume;
					`);
					assert.equal(await sendToHost(comparison, { t: "stop" }), true);
					await refreshComparison("stopped", true);
					await workbench.waitForWebview("the comparison row refreshes without losing focus from the original Resume", `
						${findTerminalRow}
						${comparisonRow}
						const resume = row?.querySelector(${resumeButton});
						return other?.querySelector('.badge')?.textContent === 'stopped' && resume?.checkVisibility()
							&& doc.hasFocus() && doc.activeElement === resume;
					`);
					await workbench.pressActivationKey("Enter");
				}
				const resumed = await waitFor("resumed fixture host is ready", () => {
					const meta = findResumed();
					return meta?.status === "idle" && meta.permissionState?.status === "ready" ? meta : undefined;
				});
				assert.equal(resumed.ompSessionId, transcriptId);
				if (comparisonId !== undefined) assert.equal(readMeta(comparisonId)?.status, "stopped");
				await waitFor("resumed fixture chat is active", () => webviewTabs(title).some(tab => tab.isActive));
				await workbench.waitForWebview("the resumed terminal answer in chat", `
					return doc.querySelector('.header .title')?.textContent === ${JSON.stringify(title)}
						&& [...doc.querySelectorAll('.transcript .msg.assistant')].some(row =>
							row.checkVisibility() && row.textContent.includes(${JSON.stringify(response)}));
				`);
				if (source === "Usage Dashboard") {
					await workbench.chooseViewAction("Sessions", "Usage Dashboard");
					await clickControl(workbench, "Open the managed session from the dashboard", `#sessions button[data-act="open"][data-key="s:${resumed.id}"]`);
					await waitFor("the same chat becomes active without opening a second tab", () => {
						const tabs = webviewTabs(title);
						return tabs.length === 1 && tabs[0].isActive;
					});
				}
			} finally {
				try {
					const meta = findResumed();
					if (meta) await stopFixtureHost(meta.id);
					if (comparisonId !== undefined) await stopFixtureHost(comparisonId);
					await vscode.window.tabGroups.close(webviewTabs("omp Usage", title));
				} finally {
					fs.rmSync(directory, { recursive: true, force: true });
					if (source === "Usage Dashboard") await config.update(includeTerminal, originalWorkspaceInclude, workspaceTarget);
					await config.update(includeTerminal, originalInclude, global);
					await config.update("extraArgs", originalArgs, global);
					await vscode.commands.executeCommand("ompPilot.refresh");
				}
			}
		});
	}

	for (const [source, route, cost, tokens] of [
		["Command Palette", "palette", 1.25, 11],
		["Command Center", "center-shortcut", 2.50, 13],
	] as const) {
		it(`opens the Usage Dashboard and reports today's spend from the ${source}`, async () => {
			const config = vscode.workspace.getConfiguration("ompPilot");
			const includeTerminal = "dashboard.includeTerminalSessions";
			const originalInclude = config.inspect<boolean>(includeTerminal)?.globalValue;
			const originalArgs = config.inspect<string[]>("extraArgs")?.globalValue;

			// The fixture profile isolates terminal history, but the complete suite can still have managed usage.
			const usage = new TranscriptUsage();
			const managed = await Promise.all(sessionIds().map(readMeta).filter(meta => meta !== undefined).map(async meta => ({
				project: meta.cwd, records: await usage.records(sessionTranscripts(meta)),
			})));
			const now = new Date();
			const yesterday = new Date(now);
			yesterday.setDate(yesterday.getDate() - 1);
			const { today, week } = summarize(managed, now.getTime()).periods;
			const todayCost = formatCost(today.cost + cost);
			const weekCost = formatCost(week.cost + cost + 0.50);
			const todayTokens = `${formatTokens(today.tokens + tokens)} tokens`;
			const weekTokens = `${formatTokens(week.tokens + tokens + 7)} tokens`;
			const todayCalls = `${today.turns + 1} call${today.turns ? "s" : ""}`;
			const weekCalls = `${week.turns + 2} calls`;
			const notice = `omp today: ${todayCost} · ${todayTokens} · ${todayCalls.replace("call", "model call")} (all omp sessions). Last 7 days: ${weekCost}.`;
			const title = `Usage fixture from the ${source}`;
			const id = randomUUID();
			const timestamp = yesterday.toISOString();
			const calls = [[timestamp, 0.50, 7], [now.toISOString(), cost, tokens]] as const;
			const transcript = [
				{ type: "session", version: 3, id, timestamp, cwd: workspace, title },
				...calls.map(([timestamp, total, totalTokens]) => ({
					type: "model_usage", provider: "fake", model: "fake-model", timestamp, usage: { totalTokens, cost: { total } },
				})),
			];
			const directory = fs.mkdtempSync(path.join(env("HOME"), "dashboard-transcripts-"));
			const closeDashboard = async () => {
				await vscode.window.tabGroups.close(webviewTabs("omp Usage"));
				await waitFor("the Usage Dashboard tab to be closed", () => webviewTabs("omp Usage").length === 0);
			};
			const expectDashboard = async () => {
				await waitFor("an active Usage Dashboard tab", () => webviewTabs("omp Usage").some(tab => tab.isActive));
				await workbench.waitForWebview("dashboard shows the fixture row and today's and weekly totals", `
					const row = [...doc.querySelectorAll('#sessions tbody tr')].find(row =>
						row.querySelector('.title')?.textContent === ${JSON.stringify(title)});
					if (!row?.checkVisibility() || row.querySelector('.badge')?.textContent !== 'terminal'
						|| row.cells[4].textContent !== '2' || row.cells[5].textContent !== ${JSON.stringify(String(tokens + 7))}
						|| row.cells[6].textContent !== ${JSON.stringify(formatCost(cost + 0.50))}
						|| row.cells[7].textContent !== ${JSON.stringify(formatCost(cost))}) return false;
					const periods = ${JSON.stringify([
						["Today", todayCost, `${todayTokens} · ${todayCalls}`],
						["Last 7 days", weekCost, `${weekTokens} · ${weekCalls}`],
					])};
					const cards = [...doc.querySelectorAll('.cards .card')];
					return periods.every(([label, spend, usage]) => {
						const card = cards.find(card => card.querySelector('.label')?.textContent === label);
						return card?.checkVisibility() && card.querySelector('.cost')?.textContent === spend
							&& card.querySelector('.muted')?.textContent === usage;
					});
				`);
			};
			try {
				fs.writeFileSync(path.join(directory, `${id}.jsonl`), [...transcript.map(line => JSON.stringify(line)), ""].join("\n"));
				await config.update("extraArgs", ["--profile", `dashboard-${id}`, "--session-dir", directory], global);
				await config.update(includeTerminal, true, global);
				await closeDashboard();
				await workbench.choosePilotCommand("Usage Dashboard", route);
				await expectDashboard();

				await closeDashboard();
				const toastMessage = ".notification-toast-container .notification-list-item-message";
				await workbench.prepareNotification();
				await workbench.waitForNativeControl(toastMessage, notice, false);
				await workbench.choosePilotCommand("Show Today's Spend", route);
				await workbench.waitForNotification(notice);
				assert.equal(webviewTabs("omp Usage").length, 0, "The spend summary should offer the dashboard without opening it");
				await workbench.activateNotificationAction(notice, "Open Dashboard", { pointer: true });
				await workbench.waitForNativeControl(toastMessage, notice, false);
				await expectDashboard();
			} finally {
				try {
					await closeDashboard();
				} finally {
					fs.rmSync(directory, { recursive: true, force: true });
					await config.update(includeTerminal, originalInclude, global);
					await config.update("extraArgs", originalArgs, global);
				}
			}
		});
	}
});
