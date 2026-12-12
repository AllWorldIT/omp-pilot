// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { gitOk, readWorktreeInfo } from "../../../src/ext/worktree-git";
import { sendToHost } from "../../../src/shared/launch";
import { sessionDir } from "../../../src/shared/protocol";
import { recordedRestorePlatformSupported } from "../../../src/shared/review-platform";
import { readLaunchArgs } from "../../../src/shared/session-config";
import type { SlimState } from "../../../src/shared/webview";
import { ChatProbe, DevTools } from "./history-probe";
import { HostClient, env, pidAlive, readMeta, readQueue, sessionIds, waitFor } from "./util";
import { Workbench } from "./workbench";

function openTabs(): Set<vscode.Tab> {
	return new Set(vscode.window.tabGroups.all.flatMap(group => group.tabs));
}

async function closeNewChatTabs(previous: ReadonlySet<vscode.Tab>): Promise<void> {
	const opened = [...openTabs()].filter(tab => !previous.has(tab) && tab.input instanceof vscode.TabInputWebview);
	if (opened.length) await vscode.window.tabGroups.close(opened);
}

describe("OMP Pilot — Live AI", function () {
	let previousTabs: ReadonlySet<vscode.Tab>;
	beforeEach(() => { previousTabs = openTabs(); });
	afterEach(() => closeNewChatTabs(previousTabs));

	it("starts real OMP from Sessions, restores a Plexus reply, and runs a queued turn after resuming", async function () {
		this.timeout(240_000);
		const workspace = env("OMP_E2E_WORKSPACE");
		const previous = new Set(sessionIds());
		const workbench = await Workbench.connect();
		let id: string | undefined;
		try {
			await vscode.commands.executeCommand("ompPilot.sessions.focus");
			await workbench.useNativeControl('.pane-header [aria-label="Sessions actions"] .action-label', "New Session");
			const session = id = await waitFor("live session created by Sessions toolbar", () => sessionIds().find(id => !previous.has(id)));
			const meta = await waitFor("live OMP socket", () => {
				const current = readMeta(session);
				if (current?.status === "stopped") throw new Error(`Live session failed to start: ${current.exitReason ?? "no reason reported"}`);
				return current?.status === "idle" && current.permissionState?.status === "ready" ? current : undefined;
			});
			assert.equal(meta.cwd, workspace);
			assert.ok(pidAlive(meta.pid) && pidAlive(meta.ompPid));
			await workbench.waitForRootActivity("ready");
			await workbench.waitForEmptyChatBanner();
			const { client } = await HostClient.connect(meta.socket, "e2e-live");
			const token = `PILOT-LIVE-${randomUUID()}`;
			try {
				const prompt = `Reply with exactly this string and no other words or punctuation: ${token}`;
				await workbench.waitForWebview("live composer has keyboard focus", `
					const input = doc.querySelector('vscode-textarea.input');
					const textarea = input?.shadowRoot?.querySelector('textarea');
					if (!input?.checkVisibility() || !textarea || textarea.disabled) return false;
					textarea.focus();
					return input.shadowRoot.activeElement === textarea;
				`);
				const desktop = await DevTools.connect();
				try {
					await desktop.request("Input.insertText", { text: prompt });
					await workbench.waitForDraft(prompt);
					await Promise.all([
						client.next("live OMP agent_end", frame => frame.t === "event" && frame.ev.type === "agent_end", 100_000),
						(async () => {
							await workbench.waitForWebview("activate Send for the live composer draft", `
								const send = doc.querySelector('vscode-button[aria-label="Send message"]');
								if (!send?.checkVisibility() || send.disabled) return false;
								send.click();
								return true;
							`);
							await workbench.waitForWebview("live composer admits and clears the draft", `
								const input = doc.querySelector('vscode-textarea.input');
								if (input?.checkVisibility() && input.value === '') return true;
								const status = doc.querySelector('.prompt-status:not(.sr-only)');
								if (status?.checkVisibility() && status.textContent && status.textContent !== 'Sending…') throw new Error(status.textContent);
								return false;
							`);
							await workbench.waitForFirstPromptWithoutBanner(prompt);
						})(),
					]);
				} finally {
					desktop.close();
				}
				await workbench.waitForRestoredAssistant(token);
			} finally {
				client.close();
			}
			const transcript = await waitFor("live reply transcript path persisted", () => readMeta(session)?.ompSessionFile);
			await workbench.chooseChatSessionAction("Stop session");
			await waitFor("both original live processes stopped", () => readMeta(session)?.status === "stopped" && !pidAlive(meta.pid) && !pidAlive(meta.ompPid), 15_000);
			await workbench.chooseChatSessionAction("Resume session");
			const resumed = await waitFor("real OMP resumes in a new host", () => {
				const current = readMeta(session);
				return current?.status === "idle" && current.pid !== meta.pid && pidAlive(current.ompPid) ? current : undefined;
			});
			assert.equal(resumed.ompSessionFile, transcript);
			await workbench.waitForRootActivity("ready");
			await workbench.waitForRestoredAssistant(token);

			const tasks = '.customview-tree [role="tree"][aria-label="Tasks"]';
			const rows = `${tasks} [role="treeitem"]`;
			const labels = `${rows} .label-name`;
			async function taskAction(label: string): Promise<void> {
				await workbench.waitForNativeControl(labels, resumed.title);
				await workbench.waitForNativeListSettled(tasks);
				await workbench.useNativeControl(`${rows}[aria-level="1"]`, undefined, "hover");
				await workbench.useNativeControl(`${rows}:hover .action-label`, label);
			}
			await vscode.commands.executeCommand("ompPilot.tasks.focus");
			const queuedToken = `PILOT-QUEUE-${randomUUID()}`;
			const taskTitle = `Reply with exactly this string and no other words or punctuation: ${queuedToken}`;
			await taskAction("Add Task…");
			await workbench.quickInput("New task", { text: taskTitle });
			const pending = await waitFor("live prompt queued on the selected session", () => readQueue(session)?.tasks.find(task => task.title === taskTitle));
			assert.equal(pending.status, "pending");
			await taskAction("Start Queue");
			const done = await waitFor("real OMP completes the queued turn", () => {
				const task = readQueue(session)?.tasks.find(task => task.id === pending.id);
				if (task?.status === "failed") throw new Error(`Live queued turn failed: ${task.summary ?? "no response"}`);
				return task?.status === "done" ? task : undefined;
			}, 100_000);
			assert.equal(done.summary, queuedToken);
			await vscode.commands.executeCommand("ompPilot.tasks.focus");
			await taskAction("Open Chat");
			await workbench.waitForRestoredAssistant(queuedToken);

			await workbench.choosePilotCommand("Show Today's Spend", "palette");
			await workbench.waitForNativeControl('.notification-toast-container .monaco-button', "Open Dashboard");
			await workbench.useNativeControl('.notification-toast-container .monaco-button', "Open Dashboard");
			const openChat = JSON.stringify(`#sessions button[data-act="open"][data-key="s:${session}"]`);
			await workbench.waitForWebview("usage dashboard counts both real Plexus turns for the selected session", `
				const button = doc.querySelector(${openChat});
				const row = button?.closest('tr');
				return row?.checkVisibility() && row.cells[4].textContent === '2' && Number(row.cells[5].dataset.v) > 0;
			`);
			await workbench.waitForWebview("dashboard opens the owning live chat", `
				const button = doc.querySelector(${openChat});
				if (!button?.checkVisibility()) return false;
				button.click();
				return true;
			`);
			await workbench.waitForRestoredAssistant(queuedToken);
			await workbench.waitForRootActivity("ready");
			await workbench.waitForWebview("Context pill fills from live OMP usage and opens details in the owning chat", `
				const pill = doc.querySelector('.footer .context-pill');
				const details = doc.querySelector('#usage-details');
				if (!pill?.checkVisibility() || !details || pill.querySelector('.meter')?.checkVisibility()) return false;
				const fill = doc.defaultView.getComputedStyle(pill, '::before');
				const remainingWidth = Number(fill.clipPath.match(/^inset\\(0px ([\\d.]+)% 0px 0px\\)$/)?.[1] ?? (fill.clipPath === 'inset(0px)' ? 0 : NaN));
				if (!fill.backgroundImage.startsWith('linear-gradient(') || !(remainingWidth >= 0 && remainingWidth < 100)) return false;
				if (details.hidden) pill.click();
				const [used, capacity, , percent] = details.querySelectorAll('[data-usage-section="context"] dd');
				if (!details.checkVisibility() || !percent || pill.textContent !== 'Context: ' + percent.textContent) return false;
				const occupied = Number(used.textContent.replaceAll(/[^0-9]/g, '')) / Number(capacity.textContent.replaceAll(/[^0-9]/g, '')) * 100;
				if (!(occupied > 0) || Math.abs(100 - remainingWidth - Math.min(100, occupied)) > 0.051) return false;
				if (details.querySelector('.usage-details-close') || doc.activeElement !== details.querySelector('.usage-details-content')) return false;
				pill.click();
				return details.hidden && pill.getAttribute('aria-expanded') === 'false';
			`);
			const original = fs.readFileSync(transcript, "utf8");
			assert.ok(original.includes(token) && original.includes(queuedToken));
			await workbench.waitForWebview("fork the earlier composer prompt, not the queued turn", `
				const target = [...doc.querySelectorAll('.msg.user')].find(row => row.querySelector('.bubble')?.textContent.includes(${JSON.stringify(token)}));
				const button = target?.querySelector('[aria-label^="Fork:"]');
				if (!button?.checkVisibility() || button.disabled) return false;
				button.click();
				return true;
			`);
			const fork = await waitFor("real OMP writes a new transcript cut at the selected prompt", () => {
				const file = readMeta(session)?.ompSessionFile;
				return file && file !== transcript && fs.existsSync(file) ? file : undefined;
			});
			const userPrompts = fs.readFileSync(fork, "utf8").trimEnd().split("\n").flatMap(line => {
				const { message } = JSON.parse(line) as { message?: { role: string; content: { text?: string }[] } };
				return message?.role === "user" ? message.content.flatMap(part => part.text ?? []) : [];
			});
			assert.equal(userPrompts.length, 1);
			assert.ok(userPrompts[0]?.includes(token));
			assert.equal(fs.readFileSync(transcript, "utf8"), original);

			await workbench.waitForWebview("restore the checkpoint on the displayed fork", `
				const conversation = doc.querySelector('.transcript');
				if (!conversation?.textContent.includes('Forked: continuing from that message in a new transcript.')) return false;
				const target = [...conversation.querySelectorAll('.msg.user')].find(row => row.querySelector('.bubble')?.textContent.includes(${JSON.stringify(token)}));
				const button = target?.querySelector('[aria-label^="Restore Checkpoint:"]');
				if (!button?.checkVisibility() || button.disabled) return false;
				button.click();
				return true;
			`);
			await workbench.confirm("Restore", "Restore the checkpoint before this prompt?");
			await workbench.waitForWebview("checkpoint rewinds the fork only", `
				const conversation = doc.querySelector('.transcript');
				const text = conversation?.textContent ?? '';
				if (text.includes('Checkpoint not restored:')) throw new Error(text.slice(text.indexOf('Checkpoint not restored:')));
				return text.includes('The conversation was rewound.') && !conversation.querySelector('.msg.user');
			`);
			await workbench.waitForDraft(`Reply with exactly this string and no other words or punctuation: ${token}`);
			assert.equal(fs.readFileSync(transcript, "utf8"), original);
			await workbench.waitForRootActivity("ready");
			await workbench.waitForWebview("redo from the live chat header chip", `
				const chip = [...doc.querySelectorAll('.header-actions .chip-btn')].find(button => button.textContent.trim() === 'Redo Checkpoint');
				if (!chip?.checkVisibility() || chip.disabled) return false;
				chip.click();
				return true;
			`);
			await waitFor("redo returns to the live fork", () => readMeta(session)?.ompSessionFile === fork);
			await workbench.waitForDraft("");
			await workbench.waitForRootActivity("ready");
			await workbench.waitForWebview("edit and resend the selected prompt on the live fork", `
				const row = [...doc.querySelectorAll('.msg.user')].find(row => row.querySelector('.bubble')?.textContent.includes(${JSON.stringify(token)}));
				const action = row?.querySelector('[aria-label^="Edit & resend from here"]');
				if (!action?.checkVisibility() || action.disabled) return false;
				action.click();
				return true;
			`);
			await workbench.waitForDraft(`Reply with exactly this string and no other words or punctuation: ${token}`);
			await workbench.waitForWebview("the original prompt is no longer in the displayed transcript", `
				const conversation = doc.querySelector('.transcript');
				return conversation?.checkVisibility() && !conversation.querySelector('.msg.user');
			`);
			const replacement = `PILOT-RESEND-${randomUUID()}`;
			await workbench.sendComposerMessage(`Reply with exactly ${replacement} and nothing else.`);
			await workbench.waitForDraft("");
			await workbench.waitForWebview("renders the replacement assistant reply", `
				return [...doc.querySelectorAll('.transcript .msg.assistant')].some(row => row.checkVisibility() && row.textContent.includes(${JSON.stringify(replacement)}));
			`);
			const resent = await waitFor("edit and resend persists the reply in a new branch", () => {
				const file = readMeta(session)?.ompSessionFile;
				if (!file || file === fork || file === transcript || !fs.existsSync(file)) return;
				const contents = fs.readFileSync(file, "utf8");
				const hasReply = contents.trimEnd().split("\n").some(line => {
					const { message } = JSON.parse(line) as { message?: { role: string; content: { type: string; text?: string }[] } };
					return message?.role === "assistant" && message.content.some(part => part.type === "text" && part.text?.includes(replacement));
				});
				return hasReply ? contents : undefined;
			});
			assert.ok(!resent.includes(token) && !resent.includes(queuedToken));
			assert.equal(fs.readFileSync(transcript, "utf8"), original);

			await workbench.waitForRootActivity("ready");
			const handoff = "Continue Session in omp's Terminal UI";
			for (const [placement, activate] of [
				["Command Center", async (title: string) => {
					await workbench.choosePilotCommand(handoff, "center-shortcut");
					await workbench.pickByPlaceholder("Continue which session in omp's terminal UI?", title);
				}],
				["Command Palette", async (title: string) => {
					await workbench.choosePilotCommand(handoff, "palette");
					await workbench.pickByPlaceholder("Continue which session in omp's terminal UI?", title);
				}],
				["Sessions row", async (title: string) => {
					await vscode.commands.executeCommand("ompPilot.sessions.focus");
					const tree = '.customview-tree [role="tree"][aria-label="Sessions"]';
					const labels = `${tree} [role="treeitem"] .monaco-icon-name-container`;
					await workbench.waitForNativeControl(labels, title);
					await workbench.waitForNativeListSettled(tree);
					const desktop = await DevTools.connect();
					try {
						const result = await desktop.request<{ result?: { value?: boolean } }>("Runtime.evaluate", {
							expression: `(() => {
								const label = [...document.querySelectorAll(${JSON.stringify(labels)})].find(el =>
									el.checkVisibility() && el.textContent.trim() === ${JSON.stringify(title)});
								if (!label) return false;
								const { x, y, width, height } = label.getBoundingClientRect();
								label.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true,
									button: 2, clientX: x + width / 2, clientY: y + height / 2 }));
								return true;
							})()`,
							returnByValue: true,
						});
						assert.equal(result?.result?.value, true, "the live row receives the contextmenu event");
					} finally {
						desktop.close();
					}
					await workbench.chooseNativeMenu(handoff);
				}],
			] as const) {
				const before = await waitFor(`replacement branch is idle before handoff from ${placement}`, () => {
					const current = readMeta(session);
					return current?.status === "idle" && current.ompSessionFile ? { meta: current, file: current.ompSessionFile } : undefined;
				});
				await activate(before.meta.title);
				const terminal = await waitFor(`${placement} opens a terminal for the selected live transcript`, () => vscode.window.terminals.find(candidate => candidate.name === `omp · ${before.meta.title}`));
				let terminalPid: number | undefined;
				try {
					terminalPid = await terminal.processId;
					assert.ok(pidAlive(terminalPid));
					if (process.platform === "linux") {
						const proc = `/proc/${terminalPid}/cmdline`;
						await waitFor("real terminal OMP is running with the selected transcript and no RPC mode", () => {
							const args = fs.readFileSync(proc, "utf8").split("\0");
							return args.includes(before.file) && !args.includes("--mode");
						});
					}
					assert.equal(readMeta(session)?.status, "stopped");
					assert.ok(!pidAlive(before.meta.pid) && !pidAlive(before.meta.ompPid));
				} finally {
					terminal.dispose();
				}
				await waitFor(`terminal exits after ${placement} handoff and a new host resumes the same transcript`, () => {
					const current = readMeta(session);
					return !pidAlive(terminalPid) && current?.status === "idle" && current.pid !== before.meta.pid && pidAlive(current.ompPid) && current.ompSessionFile === before.file;
				}, 20_000);
			}

			const beforePlan = await waitFor("the resumed replacement branch is ready", () => {
				const meta = readMeta(session);
				return meta?.status === "idle" && meta.permissionState?.status === "ready" ? meta : undefined;
			});
			await workbench.choosePilotCommand("Set Permission Mode…", "palette");
			await workbench.pickByPlaceholder("Set the permission mode of which session?", beforePlan.title);
			await workbench.pickByPlaceholder("Native OMP approval policy (Plan adds a read-only tool gate)", "Plan");
			await waitFor("real host acknowledges Plan without restarting", () => {
				const current = readMeta(session);
				return current?.permissionMode === "plan" && current.permissionState?.status === "ready" && current.pid === beforePlan.pid && current.ompPid === beforePlan.ompPid;
			});
			const terminals = [...vscode.window.terminals];
			await workbench.choosePilotCommand(handoff, "center-shortcut");
			await workbench.pickByPlaceholder("Continue which session in omp's terminal UI?", beforePlan.title);
			await workbench.waitForNotification("Terminal handoff is unavailable in Plan mode: OMP's terminal does not enforce Pilot's read-only gate. Switch modes explicitly before continuing in the terminal.");
			assert.deepEqual([...vscode.window.terminals], terminals);
			const afterRefusal = readMeta(session);
			assert.equal(afterRefusal?.pid, beforePlan.pid);
			assert.equal(afterRefusal?.ompPid, beforePlan.ompPid);
			assert.equal(afterRefusal?.ompSessionFile, beforePlan.ompSessionFile);
			assert.equal(afterRefusal?.permissionMode, "plan");
			assert.ok(pidAlive(afterRefusal?.pid) && pidAlive(afterRefusal?.ompPid));
		} finally {
			workbench.close();
			const session = id;
			if (session) {
				const current = readMeta(session);
				// Cleanup must not open a Stop confirmation if a turn is still settling.
				if (current && current.status !== "stopped") await sendToHost(current, { t: "stop" });
				await waitFor("live session processes exited", () => {
					const current = readMeta(session);
					return current?.status === "stopped" && !pidAlive(current.pid) && !pidAlive(current.ompPid);
				}, 15_000);
			}
		}
	});

	it("stages a file pill and sends the fixture contents to real OMP", async function () {
		this.timeout(120_000);
		const workspace = env("OMP_E2E_WORKSPACE");
		const title = "Live file mention";
		const previous = new Set(sessionIds());
		const workbench = await Workbench.connect(title);
		const fixture = fs.mkdtempSync(path.join(workspace, "live-mention-"));
		const file = vscode.Uri.file(path.join(fixture, "evidence.txt"));
		const relative = path.relative(workspace, file.fsPath);
		const contents = [`PILOT-FILE-MENTION-${randomUUID()}`].join("\n");
		let id: string | undefined;
		try {
			fs.writeFileSync(file.fsPath, contents);
			await vscode.commands.executeCommand("ompPilot.newSession", workspace);
			const session = id = await waitFor("new real OMP session for the file mention", () => sessionIds().find(candidate => !previous.has(candidate)));
			const meta = await waitFor("real OMP is ready for the file mention", () => {
				const current = readMeta(session);
				if (current?.status === "stopped") throw new Error(`File mention session stopped: ${current.exitReason ?? "no reason reported"}`);
				return current?.status === "idle" && current.permissionState?.status === "ready" && pidAlive(current.ompPid) ? current : undefined;
			});
			const { client } = await HostClient.connect(meta.socket, "e2e-live-file-mention");
			try {
				client.send({ t: "rename", title });
				await workbench.waitForRootActivity("ready");
				await workbench.waitForDraft("");
				await vscode.window.showTextDocument(file, { preview: false, selection: new vscode.Range(0, 0, 0, 0) });
				await vscode.commands.executeCommand("editor.action.showContextMenu");
				await workbench.chooseNativeMenu("Add to omp Chat");
				const reference = `@${relative} `;
				await workbench.waitForDraft(reference);
				await workbench.waitForMentionPills(relative);

				// Append directions without replacing or re-entering the native command's reference.
				const prompt = "Reply OK to acknowledge the attached context. Do not call tools.";
				await workbench.placeDraftCaretAtEnd(reference);
				const desktop = await DevTools.connect();
				try {
					await desktop.request("Input.insertText", { text: prompt });
				} finally {
					desktop.close();
				}
				await workbench.waitForDraft(`${reference}${prompt}`);
				await workbench.waitForWebview("send the staged draft in its owning chat", `
					const send = doc.querySelector('[aria-label="Send message"]');
					if (!send?.checkVisibility() || send.disabled) return false;
					send.click();
					return true;
				`, true);
				await workbench.waitForDraft("");
				await workbench.waitForMentionPills();
				await client.next("real OMP settles the file-mention turn", frame => frame.t === "event" && frame.ev.type === "agent_end", 65_000);
				const mention = await waitFor("real OMP retains the referenced file in its transcript", () => {
					const transcript = readMeta(session)?.ompSessionFile;
					if (!transcript) return;
					for (const line of fs.readFileSync(transcript, "utf8").split("\n").filter(Boolean)) {
						const { type, message } = JSON.parse(line) as {
							type: string;
							message?: { role: string; files?: { path: string; content: string }[] };
						};
						if (type !== "message" || message?.role !== "fileMention") continue;
						const match = message.files?.find(item => item.path === relative);
						if (match) return match;
					}
				}, 10_000);
				assert.ok(mention.content.includes(contents), "The retained fileMention must contain the fixture's unique contents");
			} finally {
				client.close();
			}
		} finally {
			workbench.close();
			try {
				const meta = id && readMeta(id);
				if (meta) {
					if (meta.status !== "stopped") await sendToHost(meta, { t: "stop" });
					await waitFor("file mention host and OMP processes exit", () => !pidAlive(meta.pid) && !pidAlive(meta.ompPid), 15_000);
				}
			} finally {
				const tabs = [...openTabs()].filter(tab => tab.input instanceof vscode.TabInputText && tab.input.uri.fsPath === file.fsPath);
				if (tabs.length) await vscode.window.tabGroups.close(tabs);
				fs.rmSync(fixture, { recursive: true, force: true });
			}
		}
	});

	it("queues two real built-in ask calls and activates each form only after its predecessor submits", async function () {
		this.timeout(120_000);
		const previous = new Set(sessionIds());
		const fixture = fs.mkdtempSync(path.join(env("OMP_E2E_WORKSPACE"), "live-exclusive-asks-"));
		const forms = [
			{ heading: "Rollout region", question: "Which region should receive the rollout?", name: "region", options: [{ label: "East preview", value: "east" }, { label: "West preview", value: "west" }] },
			{ heading: "Verification plan", question: "Which checks should run?", name: "checks", options: [{ label: "Smoke test", value: "smoke" }, { label: "Full verification", value: "full" }] },
		];
		const html = forms.map(form => [
			"<form>", `<h2>${form.heading}</h2>`, `<fieldset><legend>${form.question}</legend>`,
			...form.options.map((option, index) => `<label><input type="radio" name="${form.name}" value="${option.value}"${index ? "" : " checked"}>${option.label}</label>`),
			"</fieldset>", "</form>",
		].join("\n"));
		const config = vscode.workspace.getConfiguration("ompPilot");
		const previousArgs = config.inspect<string[]>("extraArgs")?.globalValue;
		let id: string | undefined;
		let workbench: Workbench | undefined;
		try {
			// The live harness defaults to --tools read. Explicitly select the real built-in ask.
			const args = [...(previousArgs ?? [])];
			const tools = args.indexOf("--tools");
			if (tools < 0) args.push("--tools", "read,ask");
			else args[tools + 1] = "read,ask";
			await config.update("extraArgs", args, vscode.ConfigurationTarget.Global);
			workbench = await Workbench.connect({ cwd: fixture });
			await vscode.commands.executeCommand("ompPilot.newSession", fixture);
			const session = id = await waitFor("new real OMP exclusive asks session", () => sessionIds().find(candidate => !previous.has(candidate)));
			const meta = await waitFor("real OMP exclusive asks session ready", () => {
				const current = readMeta(session);
				if (current?.status === "stopped") throw new Error(`Exclusive asks session stopped: ${current.exitReason ?? "no reason reported"}`);
				return current?.status === "idle" && current.permissionState?.status === "ready" && pidAlive(current.ompPid) ? current : undefined;
			});
			const { client } = await HostClient.connect(meta.socket, "e2e-live-exclusive-asks");
			try {
				await workbench.sendComposerMessage(`Call the built-in ask tool exactly twice in parallel, in one assistant response, with these exact HTML forms in this order and no other tools: ${JSON.stringify(html)}. Wait for me to submit both forms; do not answer the questions yourself. After both calls return, report both display answers exactly.`);
				const first = await client.next("first real built-in ask form", frame => frame.t === "event" && (frame.ev.type === "agent_end" || frame.ev.type === "extension_ui_request" && frame.ev.method === "form"), 55_000);
				assert.ok(first.t === "event" && first.ev.type === "extension_ui_request" && typeof first.ev.id === "string" && typeof first.ev.html === "string", "model must invoke the built-in ask tool before ending its turn");
				const firstId = first.ev.id;
				assert.equal(first.ev.html, html[0]);
				await workbench.waitForQuestions(1, 2);
				await workbench.waitForQuestionSummary('[data-tool-family="ask"]', [forms[0].heading, forms[0].question], forms[0].options.map(option => option.label));
				await workbench.waitForQuestionSummary('[data-tool-family="ask"]', [forms[1].heading, forms[1].question], forms[1].options.map(option => option.label));
				await workbench.clickQuestionsControl("Questions (2)");
				await workbench.waitForQuestions(1, 2, { id: firstId, prompt: forms[0].question });
				await workbench.waitForWebview("only the first real ask form is active and the queued second question is read-only", `
					const active = [...doc.querySelectorAll('#questions-panel .dialog[data-request-id]')].filter(dialog => dialog.checkVisibility());
					const preview = doc.querySelector('#questions-panel .queued-ask');
					return active.length === 1 && active[0].dataset.requestId === ${JSON.stringify(firstId)}
						&& preview?.hidden && preview.textContent.includes('Queued')
						&& preview.textContent.includes(${JSON.stringify(forms[1].question)})
						&& !preview.querySelector('input, select, textarea, button, vscode-button, [role=button]');
				`);
				await workbench.clickQuestionsControl("Next question");
				await workbench.waitForWebview("queued real ask preview cannot submit before activation", `
					const preview = doc.querySelector('#questions-panel .queued-ask:not([hidden])');
					const active = [...doc.querySelectorAll('#questions-panel .dialog[data-request-id]')].filter(dialog => dialog.checkVisibility());
					return preview?.checkVisibility() && preview.textContent.includes(${JSON.stringify(forms[1].question)})
						&& !preview.querySelector('input, select, textarea, button, vscode-button, [role=button]') && active.length === 0;
				`);
				assert.equal(client.received.filter(frame => frame.t === "event" && frame.ev.type === "extension_ui_request" && frame.ev.method === "form").length, 1,
					"the second built-in ask must remain queued until the first form submits");
				await workbench.clickQuestionsControl("Previous question");
				await workbench.waitForQuestions(1, 2, { id: firstId, prompt: forms[0].question });
				await workbench.clickDialogControl(firstId, "West preview");
				await workbench.clickDialogControl(firstId, "Submit");
				const second = await client.next("second real built-in ask activates after the first submission", frame => frame.t === "event"
					&& frame.ev.type === "extension_ui_request" && frame.ev.method === "form", 55_000);
				assert.ok(second.t === "event" && typeof second.ev.id === "string" && typeof second.ev.html === "string");
				const secondId = second.ev.id;
				assert.notEqual(firstId, secondId);
				assert.equal(second.ev.html, html[1]);
				await workbench.waitForQuestions(1, 1, { id: secondId, prompt: forms[1].question });
				await workbench.clickDialogControl(secondId, "Full verification");
				await workbench.clickDialogControl(secondId, "Submit");
				await client.next("both real asks settle", frame => frame.t === "event" && frame.ev.type === "agent_end", 55_000);
				for (const requestId of [firstId, secondId]) {
					assert.equal(client.received.filter(frame => frame.t === "ui_resolved" && frame.id === requestId).length, 1,
						`request ${requestId} must be resolved exactly once`);
				}
				const transcript = readMeta(session)?.ompSessionFile;
				assert.ok(transcript);
				type NativeMessage = {
					role: string;
					content?: { type: string; id?: string; name?: string; arguments?: { html?: string }; text?: string }[];
					toolName?: string;
					toolCallId?: string;
					isError?: boolean;
					details?: { answers?: { name: string; question: string; answer: string }[] };
				};
				const messages = fs.readFileSync(transcript, "utf8").split("\n").filter(Boolean).flatMap(line => {
					const entry = JSON.parse(line) as { type: string; message?: NativeMessage };
					return entry.type === "message" && entry.message ? [entry.message] : [];
				});
				const batches = messages.filter(message => message.role === "assistant").flatMap(message => {
					const batch = message.content?.filter(block => block.type === "toolCall" && block.name === "ask") ?? [];
					return batch.length === 2 ? [batch] : [];
				});
				assert.equal(batches.length, 1, "both exclusive ask calls must be announced in the same assistant response");
				const calls = batches[0];
				assert.equal(calls.length, 2, "the model must call the built-in ask tool exactly twice");
				assert.deepEqual(calls.map(call => call.arguments?.html), html);
				assert.ok(calls.every(call => typeof call.id === "string"));
				const results = calls.map(call => messages.filter(message => message.role === "toolResult" && message.toolName === "ask" && message.toolCallId === call.id));
				assert.ok(results.every(result => result.length === 1));
				for (const [index, [result]] of results.entries()) {
					const form = forms[index];
					const choice = form.options[1];
					assert.equal(result.isError, false);
					assert.deepEqual(result.details?.answers, [{ name: form.name, question: form.question, answer: choice.label }]);
					assert.equal(result.content?.length, 1);
					assert.equal(result.content?.[0].type, "text");
					assert.equal(result.content?.[0].text?.trimEnd(), `User answers:\n${JSON.stringify({ [form.name]: choice.value }, null, 2)}`);
				}
				await workbench.waitForWebview("the two real ask cards show their exact answers", `
					const cards = [...doc.querySelectorAll('[data-tool-call-id] [data-tool-family="ask"] .question-summary-item')];
					const answerFor = prompt => cards.find(item => item.querySelector('.question-summary-heading, .question-summary-prompt')?.textContent.trim() === prompt)
						?.querySelector('.question-summary-answer')?.textContent.trim();
					return answerFor(${JSON.stringify(forms[0].question)}) === 'West preview'
						&& answerFor(${JSON.stringify(forms[1].question)}) === 'Full verification';
				`);
				await workbench.waitForQuestions();
			} finally {
				client.close();
			}
		} finally {
			workbench?.close();
			try {
				const meta = id && readMeta(id);
				if (meta) {
					if (meta.status !== "stopped") await sendToHost(meta, { t: "stop" });
					await waitFor("exclusive asks host and OMP processes exit", () => !pidAlive(meta.pid) && !pidAlive(meta.ompPid), 15_000);
				}
			} finally {
				await config.update("extraArgs", previousArgs, vscode.ConfigurationTarget.Global);
				fs.rmSync(fixture, { recursive: true, force: true });
			}
		}
	});

	it("accepts a real OMP multi-question ask one answer at a time alongside an HTML form", async function () {
		this.timeout(120_000);
		const previous = new Set(sessionIds());
		const fixture = fs.mkdtempSync(path.join(env("OMP_E2E_WORKSPACE"), "live-questions-"));
		const extension = path.join(fixture, "pilot-questions.ts");
		const toolName = "pilot_questions_fixture";
		const questions = [
			{ id: "fruit", question: "Which fruit goes in the sample basket?", options: [{ label: "Apple" }, { label: "Pear" }] },
			{ id: "colour", question: "What colour is the sample basket?", options: [{ label: "Blue" }, { label: "Green" }] },
		];
		const formPrompt = "Which label goes on the sample basket?";
		const formChoices = ["Round label", "Square label"];
		const html = [
			"<form>",
			`<h2>${formPrompt}</h2>`,
			"<fieldset><legend>Basket label</legend>",
			`<label><input type="radio" name="shape" value="round" checked>${formChoices[0]}</label>`,
			`<label><input type="radio" name="shape" value="square">${formChoices[1]}</label>`,
			"</fieldset>",
			"</form>",
		].join("\n");
		const config = vscode.workspace.getConfiguration("ompPilot");
		const previousArgs = config.inspect<string[]>("extraArgs")?.globalValue;
		let id: string | undefined;
		let workbench: Workbench | undefined;
		try {
			// One extension call presents both real RPC surfaces before either can settle.
			fs.writeFileSync(extension, [
				'import { Type } from "typebox";',
				"export default function (pi) {",
				"  pi.registerTool({",
				`    name: ${JSON.stringify(toolName)},`,
				'    label: "Sample basket questions",',
				'    description: "Ask the two synthetic sample basket questions and present the basket label form, then report the exact answers.",',
				'    approval: "read",',
				'    loadMode: "essential",',
				"    parameters: Type.Object({}),",
				"    async execute(_id, _params, signal, _update, ctx) {",
				"      if (!ctx.ui.askDialog || !ctx.ui.formDialog) throw new Error('OMP did not enable both dialog types');",
				"      const [answer, form] = await Promise.all([",
				`        ctx.ui.askDialog(${JSON.stringify(questions)}, { signal }),`,
				`        ctx.ui.formDialog(${JSON.stringify(html)}, { signal }),`,
				"      ]);",
				"      if (answer?.kind !== 'submit') throw new Error('User did not submit the two answers');",
				"      if (!form) throw new Error('User did not submit the basket label form');",
				"      const details = { answers: answer.results, form: form.data };",
				"      return { content: [{ type: 'text', text: JSON.stringify(details) }], details };",
				"    },",
				"  });",
				'  pi.on("session_start", async () => {',
				`    await pi.setActiveTools([...new Set([...pi.getActiveTools(), ${JSON.stringify(toolName)}])]);`,
				"  });",
				"}", "",
			].join("\n"), { flag: "wx" });
			await config.update("extraArgs", [...(previousArgs ?? []), "--extension", extension], vscode.ConfigurationTarget.Global);
			workbench = await Workbench.connect({ cwd: fixture });
			await vscode.commands.executeCommand("ompPilot.newSession", fixture);
			const session = id = await waitFor("new real OMP questions session", () => sessionIds().find(candidate => !previous.has(candidate)));
			const meta = await waitFor("real OMP questions session ready", () => {
				const current = readMeta(session);
				if (current?.status === "stopped") throw new Error(`Questions session stopped: ${current.exitReason ?? "no reason reported"}`);
				return current?.status === "idle" && current.permissionState?.status === "ready" && pidAlive(current.ompPid) ? current : undefined;
			});
			const { client } = await HostClient.connect(meta.socket, "e2e-live-questions");
			try {
				await workbench.sendComposerMessage(`Call the ${toolName} tool exactly once now with no arguments. Do not answer the questions yourself or call other tools. After the tool returns, acknowledge the result.`);
				const requests = new Map<string, string>();
				for (let i = 0; i < 2; i++) {
					const request = await client.next("real OMP presents the ask and form before either is answered", frame => frame.t === "event"
						&& (frame.ev.type === "agent_end" || frame.ev.type === "extension_ui_request" && (frame.ev.method === "ask" || frame.ev.method === "form")), 55_000);
					assert.ok(request.t === "event" && request.ev.type === "extension_ui_request" && typeof request.ev.id === "string" && typeof request.ev.method === "string", "the model must invoke both real dialogs");
					if (request.ev.method === "ask") assert.deepEqual(request.ev.questions, questions);
					else assert.equal(request.ev.html, html);
					requests.set(request.ev.method, request.ev.id);
				}
				const requestId = requests.get("ask");
				const formId = requests.get("form");
				assert.ok(requestId && formId && requestId !== formId, "both requests must be outstanding at once");
				const second = { id: requestId, prompt: questions[1].question };
				await workbench.waitForQuestions(1, 3);
				await workbench.waitForQuestionSummary('.pilot-question[data-status="pending"]', questions.map(question => question.question), questions.flatMap(question => question.options.map(option => option.label)));
				await workbench.waitForQuestionSummary('.pilot-question[data-status="pending"]', [formPrompt, "Basket label"], formChoices);
				await workbench.clickQuestionsControl("Questions (3)");
				await workbench.waitForQuestions(1, 3, { id: requestId, prompt: questions[0].question });
				await workbench.clickDialogControl(requestId, "Pear");
				await workbench.clickDialogControl(requestId, "Accept answer");
				await workbench.waitForQuestions(2, 3, second);
				assert.ok(!client.received.some(frame => frame.t === "ui_resolved" && (frame.id === requestId || frame.id === formId)), "first answer must not resolve either request");
				await workbench.clickQuestionsControl("Questions (3)");
				await workbench.waitForQuestions(2, 3);
				await workbench.clickQuestionsControl("Next question");
				await workbench.waitForQuestions(3, 3);
				await workbench.clickQuestionsControl("Questions (3)");
				await workbench.waitForQuestions(3, 3, { id: formId, prompt: formPrompt });
				await workbench.clickDialogControl(formId, formChoices[1]);
				await workbench.clickDialogControl(formId, "Submit");
				await client.next("the real OMP form settles independently", frame => frame.t === "ui_resolved" && frame.id === formId);
				assert.ok(!client.received.some(frame => frame.t === "ui_resolved" && frame.id === requestId), "the form must not submit the partial ask");
				await workbench.waitForQuestionSummary('.pilot-question[data-status="resolved"]', [formPrompt, "Basket label"], formChoices);
				await workbench.waitForQuestions(2, 2, second);
				await workbench.clickDialogControl(requestId, "Green");
				await workbench.clickDialogControl(requestId, "Accept answer");
				await client.next("real OMP settles the questions turn", frame => frame.t === "event" && frame.ev.type === "agent_end", 45_000);
				for (const resolved of [requestId, formId]) {
					assert.equal(client.received.filter(frame => frame.t === "ui_resolved" && frame.id === resolved).length, 1);
				}
				// The durable result is correlated with the model's actual call even when live tool events arrive in a different order.
				const transcript = readMeta(session)?.ompSessionFile;
				assert.ok(transcript);
				type NativeMessage = {
					role: string;
					content?: { type: string; id?: string; name?: string; text?: string }[];
					toolName?: string;
					toolCallId?: string;
					isError?: boolean;
					details?: { answers?: unknown; form?: unknown };
				};
				const messages = fs.readFileSync(transcript, "utf8").split("\n").filter(Boolean).flatMap(line => {
					const entry = JSON.parse(line) as { type: string; message?: NativeMessage };
					return entry.type === "message" && entry.message ? [entry.message] : [];
				});
				const calls = messages.flatMap(message => message.role === "assistant"
					? message.content?.filter(block => block.type === "toolCall" && block.name === toolName) ?? [] : []);
				assert.equal(calls.length, 1);
				const callId = calls[0].id;
				assert.ok(typeof callId === "string" && callId.length > 0);
				const results = messages.filter(message => message.role === "toolResult" && message.toolName === toolName && message.toolCallId === callId);
				assert.equal(results.length, 1);
				const [result] = results;
				assert.equal(result.isError, false);
				const answers = questions.map(({ id, question, options }, index) => ({
					id, question, options: options.map(option => option.label), multi: false, selectedOptions: [["Pear", "Green"][index]],
				}));
				const form = { shape: "square" };
				assert.deepEqual(result.details?.answers, answers);
				assert.deepEqual(result.details?.form, form);
				assert.equal(result.content?.length, 1);
				const content = result.content?.[0];
				assert.ok(content?.type === "text" && typeof content.text === "string");
				assert.deepEqual(JSON.parse(content.text), { answers, form });
				await workbench.waitForQuestions();
			} finally {
				client.close();
			}
		} finally {
			workbench?.close();
			try {
				const meta = id && readMeta(id);
				if (meta) {
					if (meta.status !== "stopped") await sendToHost(meta, { t: "stop" });
					await waitFor("questions host and OMP processes exit", () => !pidAlive(meta.pid) && !pidAlive(meta.ompPid), 15_000);
				}
			} finally {
				await config.update("extraArgs", previousArgs, vscode.ConfigurationTarget.Global);
				fs.rmSync(fixture, { recursive: true, force: true });
			}
		}
	});

	it("attaches and reselects exact files through the live chat context picker", async function () {
		this.timeout(120_000);
		const fixture = fs.mkdtempSync(path.join(env("OMP_E2E_WORKSPACE"), "live-attachments-"));
		const filename = "evidence.txt";
		const selections = [
			// Reselect the first attachment later so the paperclip-selected path itself reaches OMP.
			{ activation: "Enter", relative: `keyboard/${filename}` },
			{ activation: "paperclip", relative: `paperclip/${filename}` },
			{ activation: "mouse", relative: `mouse/${filename}` },
		] as const;
		const decoy = `unselected/${filename}`;
		const originalReference = path.join("notes", filename);
		const replacementAttachment = `selected-attachment/${filename}`;
		const replacementReference = `selected-reference/${filename}`;
		const replacementDrop = `selected-drop/${filename}`;
		const referenceContents = `PILOT-RESELECT-REFERENCE-${randomUUID()}`;
		const unrelated = "unrelated.txt";
		let id: string | undefined;
		let workbench: Workbench | undefined;
		let desktop: DevTools | undefined;
		try {
			for (const relative of [...selections.map(item => item.relative), decoy, unrelated, originalReference, replacementAttachment, replacementReference, replacementDrop]) {
				const file = path.join(fixture, relative);
				fs.mkdirSync(path.dirname(file), { recursive: true });
				const contents = relative === replacementReference ? referenceContents : `Synthetic attachment ${relative}.`;
				fs.writeFileSync(file, [contents, ""].join("\n"), { flag: "wx" });
			}
			await vscode.commands.executeCommand("ompPilot.newSession", fixture);
			const session = id = await waitFor("new real OMP attachment session", () => sessionIds().find(candidate => readMeta(candidate)?.cwd === fixture));
			const meta = await waitFor("real OMP is ready for attachments", () => {
				const current = readMeta(session);
				if (current?.status === "stopped") throw new Error(`Attachment session stopped: ${current.exitReason ?? "no reason reported"}`);
				return current?.status === "idle" && current.permissionState?.status === "ready" && pidAlive(current.ompPid) ? current : undefined;
			});
			workbench = await Workbench.connect({ cwd: fixture });
			desktop = await DevTools.connect();
			await workbench.waitForRootActivity("ready");
			const { client } = await HostClient.connect(meta.socket, "e2e-live-attachments");
			try {
				const prefix = `Reply OK to acknowledge this synthetic fixture ${randomUUID()}. `;
				const prompt = `${prefix}Do not call tools.`;
				const inputSelector = 'vscode-textarea[aria-label="Message omp"]';
				await workbench.waitForWebview("live attachment composer has keyboard focus", `
					const input = doc.querySelector(${JSON.stringify(inputSelector)});
					const field = input?.shadowRoot?.querySelector('textarea');
					if (!input?.checkVisibility() || !field || field.disabled) return false;
					field.focus();
					return input.shadowRoot.activeElement === field;
				`, true);
				await desktop.request("Input.insertText", { text: prompt });
				await workbench.waitForDraft(prompt);

				const picker = '.quick-input-widget:has(input[placeholder="Search files to attach"])';
				const rows = `${picker} .quick-input-list .monaco-list-row`;
				const attached: string[] = [];
				for (const { activation, relative } of [{ activation: "Enter", relative: undefined }, ...selections]) {
					await workbench.waitForWebview(`position the composer caret for ${activation} on @File…`, `
						const input = doc.querySelector(${JSON.stringify(inputSelector)});
						const field = input?.shadowRoot?.querySelector('textarea');
						if (input?.value !== ${JSON.stringify(prompt)} || !field || field.disabled) return false;
						field.focus();
						field.setSelectionRange(${prefix.length}, ${prefix.length});
						return input.shadowRoot.activeElement === field;
					`, true);
					if (activation === "paperclip") {
						await workbench.waitForWebview("open Add context with the paperclip", `
							const button = doc.querySelector('[aria-label="Add context"]');
							if (!button?.checkVisibility() || button.disabled) return false;
							button.click();
							return true;
						`, true);
					} else {
						await desktop.request("Input.insertText", { text: activation === "Enter" ? "@" : "@fi" });
					}
					await workbench.waitForWebview(`first completion offers @File… for ${activation}`, `
						const options = [...doc.querySelectorAll('#composer-completion [role="option"]')];
						const option = options[0];
						if (!option?.checkVisibility() || option.querySelector('.plabel')?.textContent !== '@File…'
							|| option.getAttribute('aria-selected') !== 'true') return false;
						if (${activation !== "mouse"} && options.map(item => item.querySelector('.plabel')?.textContent).join('|')
							!== '@File…|@Editor Selection|@Active File|@Problems|@Git Changes|@Terminal Output') return false;
						if (${activation === "paperclip"} && doc.querySelector(${JSON.stringify(inputSelector)})?.value !== ${JSON.stringify(prompt)}) return false;
						return true;
					`, true);
					if (activation === "Enter") {
						for (const type of ["rawKeyDown", "keyUp"]) {
							await desktop.request("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
						}
					} else {
						await workbench.waitForNativeControl(`${picker} input`, "", false);
						await workbench.waitForWebview(`choose @File… from ${activation} completion`, `
							const option = doc.querySelector('#composer-completion [role="option"]:first-child');
							if (!option?.checkVisibility() || option.querySelector('.plabel')?.textContent !== '@File…') return false;
							option.dispatchEvent(new doc.defaultView.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
							return true;
						`, true);
					}
					await workbench.waitForNativeControl(`${picker} input`, "");
					if (relative === undefined) {
						await workbench.dismissNativeOverlay();
					} else {
						await workbench.waitForNativeControl(`${rows} .label-name`, unrelated);
						await workbench.waitForNativeControl(`${rows} .label-description`, decoy);
						const searchByPath = activation === "paperclip";
						await desktop.request("Input.insertText", { text: searchByPath ? "paperclip" : "evidence" });
						await workbench.waitForNativeControl(`${rows} .label-name`, unrelated, false);
						await workbench.waitForNativeControl(`${rows} .label-name`, filename);
						await workbench.waitForNativeControl(`${rows} .label-description`, decoy, !searchByPath);
						await workbench.useNativeControl(`${rows} .label-description`, relative);
						attached.push(path.join(fixture, relative));
					}
					await workbench.waitForNativeControl(`${picker} input`, "", false);
					await workbench.waitForWebview(`${activation} preserves the draft and stages only the exact chosen files`, `
						const input = doc.querySelector(${JSON.stringify(inputSelector)});
						const field = input?.shadowRoot?.querySelector('textarea');
						const pills = [...doc.querySelectorAll('.attachments .att-file')];
						const paths = ${JSON.stringify(attached)};
						return input?.value === ${JSON.stringify(prompt)} && !doc.querySelector('#composer-completion')?.checkVisibility()
							&& field?.selectionStart === ${prefix.length} && field.selectionEnd === ${prefix.length}
							&& input.shadowRoot.activeElement === field && doc.hasFocus()
							&& pills.length === paths.length && pills.every((pill, index) => pill.checkVisibility()
								&& pill.title === paths[index] && pill.querySelector('.draft-context-label')?.textContent === ${JSON.stringify(filename)});
					`, true);
				}

				const withReference = (relative: string) => `${prompt} @${relative} `;
				await workbench.placeDraftCaretAtEnd(prompt);
				await desktop.request("Input.insertText", { text: " @evidence" });
				await workbench.waitForWebview(`stage the exact @${originalReference} result from inline lookup`, `
					const option = [...doc.querySelectorAll('#composer-completion [role="option"]')].find(item =>
						item.querySelector('.plabel')?.textContent === ${JSON.stringify(`@${originalReference}`)});
					if (!option?.checkVisibility()) return false;
					option.scrollIntoView({ block: 'nearest' });
					option.dispatchEvent(new doc.defaultView.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
					return true;
				`, true);
				await workbench.waitForDraft(withReference(originalReference));
				await workbench.waitForMentionPills(originalReference);
				await workbench.waitForWebview("drop a synthetic non-image file in the composer", `
					const box = doc.querySelector('.input-box');
					if (!box?.checkVisibility()) return false;
					const { DataTransfer, DragEvent, File } = doc.defaultView;
					const dataTransfer = new DataTransfer();
					dataTransfer.items.add(new File([['Synthetic dropped attachment.', ''].join('\\n')], ${JSON.stringify(filename)}, { type: 'text/plain' }));
					box.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
					return true;
				`, true);
				await workbench.waitForWebview("the dropped file has a pathless attachment pill", `
					return [...doc.querySelectorAll('.attachments .att-file')].some(pill => pill.checkVisibility() && pill.title === ${JSON.stringify(filename)});
				`, true);
				const droppedIndex = attached.push(filename) - 1;
				let reference = originalReference;
				for (const { pill, identity, selected, index } of [
					{ pill: ".attachments .att-file", identity: attached[0], selected: replacementAttachment, index: 0 },
					{ pill: ".mention-chips .mchip", identity: originalReference, selected: replacementReference, index: undefined },
					{ pill: ".attachments .att-file", identity: filename, selected: replacementDrop, index: droppedIndex },
				]) {
					const replace = `${pill} .draft-context-reselect[aria-label=${JSON.stringify(`Replace ${identity}`)}]`;
					for (const accept of [false, true]) {
						await workbench.waitForWebview(`open the file pill body for ${identity}`, `
							const button = doc.querySelector(${JSON.stringify(replace)});
							if (!button?.checkVisibility() || button.disabled) return false;
							button.click();
							return true;
						`, true);
						await workbench.waitForNativeControl(`${picker} input`, "");
						await workbench.waitForNativeControl(`${rows} .label-description`, selected);
						await workbench.waitForNativeControl(`${rows} .label-description`, decoy);
						await desktop.request("Input.insertText", { text: selected });
						await workbench.waitForNativeControl(`${rows} .label-description`, decoy, false);
						await workbench.waitForNativeControl(`${rows} .label-description`, selected);
						if (accept) {
							await workbench.useNativeControl(`${rows} .label-description`, selected);
							if (index !== undefined) attached[index] = path.join(fixture, selected);
							else reference = selected;
						} else {
							await workbench.dismissNativeOverlay();
						}
						await workbench.waitForNativeControl(`${picker} input`, "", false);
						await workbench.waitForDraft(withReference(reference));
						await workbench.waitForMentionPills(reference);
						await workbench.waitForWebview(`${accept ? "reselecting" : "canceling"} ${identity} leaves exactly the expected attachment pills`, `
							const pills = [...doc.querySelectorAll('.attachments .att-file')];
							const paths = ${JSON.stringify(attached)};
							return pills.length === paths.length && pills.every((pill, index) => pill.checkVisibility()
								&& pill.title === paths[index] && pill.querySelector('.draft-context-label')?.textContent === ${JSON.stringify(filename)});
						`, true);
					}
				}

				await Promise.all([
					client.next("real OMP settles the attachment turn", frame => frame.t === "event" && frame.ev.type === "agent_end", 65_000),
					workbench.waitForWebview("explicitly send the draft and its attachments", `
						const send = doc.querySelector('[aria-label="Send message"]');
						if (!send?.checkVisibility() || send.disabled) return false;
						send.click();
						return true;
					`, true),
				]);
				await workbench.waitForFirstPromptWithoutBanner(prompt);
				await workbench.waitForDraft("");
				await workbench.waitForMentionPills();
				await workbench.waitForWebview("admission clears the attachment tray", `return !doc.querySelector('.attachments .att-file');`, true);
				const transcript = await waitFor("real OMP persisted the attachment turn", () => readMeta(session)?.ompSessionFile);
				const userTurns: string[] = [];
				const mentioned: { path: string; content: string }[] = [];
				for (const line of fs.readFileSync(transcript, "utf8").split("\n").filter(Boolean)) {
					const entry: unknown = JSON.parse(line);
					if (!entry || typeof entry !== "object" || !("message" in entry)) continue;
					const { message } = entry;
					if (!message || typeof message !== "object" || !("role" in message)) continue;
					if (message.role === "fileMention") {
						assert.ok("files" in message && Array.isArray(message.files));
						for (const file of message.files as unknown[]) {
							assert.ok(file && typeof file === "object" && "path" in file && typeof file.path === "string"
								&& "content" in file && typeof file.content === "string");
							mentioned.push({ path: file.path, content: file.content });
						}
					}
					if (message.role !== "user") continue;
					assert.ok("content" in message && Array.isArray(message.content));
					userTurns.push(message.content.map((part: unknown) => part && typeof part === "object" && "text" in part && typeof part.text === "string" ? part.text : "").join(""));
				}
				assert.equal(userTurns.length, 1, "Opening, selecting, or canceling the picker must not send a turn");
				const lines = userTurns[0].split("\n");
				assert.equal(lines[0], withReference(replacementReference).trimEnd());
				const attachments = lines.indexOf("Attached files (read them with your read tool):");
				assert.ok(attachments > 0, "The backend prompt must include an attachment section");
				assert.deepEqual(lines.slice(attachments + 1).map(line => line.replace(/ \([^()]*\)$/, "")), attached.map(file => `- ${file}`));
				assert.deepEqual(mentioned.map(file => file.path), [replacementReference], "Real OMP must auto-read only the replacement inline reference");
				assert.ok(mentioned[0].content.includes(referenceContents), "The replacement inline reference must contain the selected file's unique contents");
			} finally {
				client.close();
			}
		} finally {
			desktop?.close();
			workbench?.close();
			try {
				const meta = id && readMeta(id);
				if (meta) {
					if (meta.status !== "stopped") await sendToHost(meta, { t: "stop" });
					await waitFor("attachment session processes exit", () => !pidAlive(meta.pid) && !pidAlive(meta.ompPid), 15_000);
				}
			} finally {
				fs.rmSync(fixture, { recursive: true, force: true });
			}
		}
	});

	it("jumps to the last sent prompt from both real OMP header labels without changing the draft", async function () {
		this.timeout(150_000);
		const workspace = env("OMP_E2E_WORKSPACE");
		const title = `Live last prompt ${randomUUID().slice(0, 8)}`;
		const token = `PILOT-LAST-PROMPT-${randomUUID()}`;
		const draft = "Keep this live navigation draft unsent.";
		const previous = new Set(sessionIds());
		const driver = await DevTools.connect();
		let id: string | undefined;
		let client: HostClient | undefined;
		let panel: ChatProbe | undefined;
		try {
			await vscode.commands.executeCommand("ompPilot.newSession", workspace);
			const session = id = await waitFor("isolated live navigation session", () => sessionIds().find(candidate => !previous.has(candidate)));
			const meta = await waitFor("live navigation session is ready", () => {
				const current = readMeta(session);
				if (current?.status === "stopped") throw new Error(`Live navigation session stopped: ${current.exitReason ?? "no reason reported"}`);
				return current?.status === "idle" && current.permissionState?.status === "ready" && pidAlive(current.ompPid) ? current : undefined;
			});
			({ client } = await HostClient.connect(meta.socket, "e2e-live-last-prompt"));
			client.send({ t: "rename", title });
			panel = await waitFor(`visible live chat ${title}`, () => driver.findChat(title));
			const livePanel = panel;
			assert.ok(livePanel);
			await Promise.all([
				client.next("real OMP settles the sent navigation prompt", frame => frame.t === "event" && frame.ev.type === "agent_end", 120_000),
				livePanel.sendPrompt(`Reply with exactly this string and no other words or punctuation: ${token}`),
			]);
			const transcript = await waitFor("live OMP transcript path after the response", () => readMeta(session)?.ompSessionFile);
			await waitFor("the live model rendered the unique reply token", () => livePanel.evaluate<boolean>(`
				return [...doc.querySelectorAll('.transcript .msg.assistant')].some(row => row.textContent.includes(${JSON.stringify(token)}));
			`));
			await waitFor("real OMP settles the live chat", () => readMeta(session)?.status === "idle");
			const lastPrompt = (placement: string) => waitFor(`${placement} reveals the real human prompt and preserves the unsent draft`, () => livePanel.evaluate<boolean>(`
				const transcript = doc.querySelector('.transcript');
				const bounds = transcript.getBoundingClientRect();
				const prompt = [...transcript.querySelectorAll('.msg.user:not(.transcript-pinned)')]
					.find(row => row.querySelector('.bubble')?.textContent.includes(${JSON.stringify(token)}));
				const box = prompt?.getBoundingClientRect();
				return prompt?.checkVisibility() && box.bottom > bounds.top && box.top < bounds.bottom
					&& doc.querySelector('.follow-output').ariaPressed === 'false'
					&& doc.querySelector('vscode-textarea.input')?.value === ${JSON.stringify(draft)};
			`));
			assert.ok(await panel.evaluate<boolean>(`
				const input = doc.querySelector('vscode-textarea.input');
				const field = input?.wrappedElement;
				if (!field || field.disabled) return false;
				field.value = ${JSON.stringify(draft)};
				field.dispatchEvent(new doc.defaultView.Event('input', { bubbles: true, composed: true }));
				return input.value === ${JSON.stringify(draft)};
			`));
			const before = fs.readFileSync(transcript, "utf8");
			const beforeNavigation = client.received.length;
			for (const label of [".title", ".cwd"]) {
				assert.ok(await panel.evaluate<boolean>(`
					const follow = doc.querySelector('.follow-output');
					if (follow?.ariaPressed === 'false') follow.click();
					if (follow?.ariaPressed !== 'true') return false;
					const button = doc.querySelector('.header > button.jump-last-prompt');
					const target = button?.querySelector(${JSON.stringify(label)});
					if (!target?.checkVisibility() || button.disabled) return false;
					target.click();
					return true;
				`));
				await lastPrompt(label);
			}
			assert.equal(readMeta(session)?.cwd, workspace, "Header navigation leaves the workspace unchanged");
			assert.equal(readMeta(session)?.ompSessionFile, meta.ompSessionFile, "Header navigation leaves the real OMP conversation unchanged");
			assert.equal(fs.readFileSync(transcript, "utf8"), before, "Header navigation does not submit the draft or mutate the OMP transcript");
			assert.ok(!client.received.slice(beforeNavigation).some(frame => frame.t === "event" && frame.ev.type === "agent_start"), "Header navigation does not start a model turn");
		} finally {
			await panel?.detach();
			client?.close();
			driver.close();
			const current = id ? readMeta(id) : undefined;
			if (current && current.status !== "stopped") await sendToHost(current, { t: "stop" });
			if (current) await waitFor("live navigation OMP and host exit", () => !pidAlive(current.pid) && !pidAlive(current.ompPid));
		}
	});

	it("changes real OMP auto-compaction state and compacts through popup, menu and slash placements", async function () {
		this.timeout(300_000);
		const root = env("OMP_E2E_WORKSPACE");
		const cwd = fs.mkdtempSync(path.join(root, "context-actions-"));
		const configDir = path.join(cwd, ".omp");
		fs.mkdirSync(configDir);
		fs.writeFileSync(path.join(configDir, "config.yml"), ["compaction:", "  keepRecentTokens: 0", ""].join("\n"));
		const previous = new Set(sessionIds());
		let id: string | undefined;
		let client: HostClient | undefined;
		let workbench: Workbench | undefined;
		const tabs = openTabs();
		async function state(label: string): Promise<SlimState> {
			const request = `live-context-${label}-${randomUUID()}`;
			client!.send({ t: "rpc", cmd: { id: request, type: "get_state" } });
			const frame = await client!.next(`${label} real OMP state`, response => response.t === "response" && response.res.id === request);
			assert.ok(frame.t === "response" && frame.res.success, `${label} must have an OMP-confirmed response`);
			return frame.res.data as SlimState;
		}
		async function expectAutoState(label: string, enabled: boolean): Promise<void> {
			await waitFor(`${label} confirmed by real OMP`, async () => {
				const current = await state(`${label}-${randomUUID()}`);
				return current.autoCompactionEnabled === enabled ? current : undefined;
			}, 15_000);
		}
		async function turn(label: string): Promise<void> {
			const prompt = `Reply with exactly this string and no other words or punctuation: ${label}`;
			await Promise.all([
				client!.next(`${label} settles in real OMP`, frame => frame.t === "event" && frame.ev.type === "agent_end", 120_000),
				workbench!.sendComposerMessage(prompt),
			]);
			await workbench!.waitForRestoredAssistant(label);
		}
		async function compact(placement: string, activate: () => Promise<void>): Promise<void> {
			const previousEnds = client!.received.filter(frame => frame.t === "event" && frame.ev.type === "manual_compaction_end").length;
			await activate();
			const event = await waitFor(`${placement} receives a real OMP compaction result`, () => {
				const ends = client!.received.filter(frame => frame.t === "event" && frame.ev.type === "manual_compaction_end");
				if (ends.length <= previousEnds) return undefined;
				const end = ends.at(-1);
				return end?.t === "event" && end.ev.type === "manual_compaction_end" ? end.ev : undefined;
			}, 150_000);
			assert.equal(event.aborted, false, `${placement} compaction must not be aborted`);
			const result = event.result;
			assert.ok(result && typeof result === "object", `${placement} compaction did not commit: ${event.errorMessage ?? "no result"}`);
			const committed = result as { summary?: unknown; firstKeptEntryId?: unknown; tokensBefore?: unknown };
			const summary = committed.summary;
			assert.ok(typeof summary === "string" && typeof committed.firstKeptEntryId === "string"
				&& typeof committed.tokensBefore === "number" && committed.tokensBefore > 0,
				`${placement} needs the backend's committed compaction result`);
			await workbench!.waitForCommittedCompaction(placement, summary);
		}
		try {
			await vscode.commands.executeCommand("ompPilot.newSession", cwd);
			const session = id = await waitFor("disposable live context session", () => sessionIds().find(candidate => !previous.has(candidate)));
			const meta = await waitFor("real OMP context session ready", () => {
				const current = readMeta(session);
				if (current?.status === "stopped") throw new Error(`Real context session stopped: ${current.exitReason ?? "no reason reported"}`);
				return current?.status === "idle" && current.permissionState?.status === "ready" && pidAlive(current.ompPid) ? current : undefined;
			});
			({ client } = await HostClient.connect(meta.socket, "e2e-live-context-actions"));
			workbench = await Workbench.connect({ cwd });
			await workbench.waitForRootActivity("ready");
			assert.equal((await state("initial")).autoCompactionEnabled, true, "new OMP session reports auto-compaction on");
			await workbench.waitForWebview("open live Context usage actions", `
				const pill = doc.querySelector('.footer .context-pill');
				if (!pill?.checkVisibility()) return false;
				const popup = doc.querySelector('#usage-details');
				if (popup?.hidden) pill.click();
				const content = popup?.querySelector('.usage-details-content');
				const toggle = popup?.querySelector('[data-context-auto-compaction]');
				return !popup.hidden && content?.checkVisibility() && toggle?.getAttribute('aria-pressed') === 'true';
			`, true);
			await workbench.waitForWebview("turn off real auto-compaction in the popup", `
				const toggle = doc.querySelector('#usage-details [data-context-auto-compaction]');
				if (!toggle?.checkVisibility() || toggle.getAttribute('aria-disabled') === 'true') return false;
				toggle.click();
				return true;
			`, true);
			await expectAutoState("popup disables auto-compaction", false);
			await workbench.chooseChatSessionAction("Auto-compaction: off");
			await expectAutoState("session menu enables auto-compaction", true);
			await workbench.waitForWebview("reopen popup and confirm menu state from OMP", `
				const pill = doc.querySelector('.footer .context-pill');
				const popup = doc.querySelector('#usage-details');
				if (popup.hidden) pill.click();
				const toggle = popup.querySelector('[data-context-auto-compaction]');
				return !popup.hidden && toggle.getAttribute('aria-pressed') === 'true';
			`, true);
			await workbench.waitForWebview("enable real usage compaction control", `
				const button = doc.querySelector('#usage-details [data-context-compact]');
				return button?.checkVisibility() && button.getAttribute('aria-disabled') !== 'true';
			`, true);
			await turn(`PILOT-CONTEXT-POPUP-${randomUUID()}`);
			await turn(`PILOT-CONTEXT-POPUP-SECOND-${randomUUID()}`);
			await compact("Context popup", () => workbench!.waitForWebview("activate live Compact now", `
				const pill = doc.querySelector('.footer .context-pill');
				const popup = doc.querySelector('#usage-details');
				if (popup.hidden) pill.click();
				const button = popup.querySelector('[data-context-compact]');
				if (!button?.checkVisibility() || button.getAttribute('aria-disabled') === 'true') return false;
				button.click();
				return true;
			`, true));
			await turn(`PILOT-CONTEXT-MENU-${randomUUID()}`);
			await turn(`PILOT-CONTEXT-MENU-SECOND-${randomUUID()}`);
			await compact("session menu", () => workbench!.chooseChatSessionAction("Compact context"));
			await turn(`PILOT-CONTEXT-SLASH-${randomUUID()}`);
			await turn(`PILOT-CONTEXT-SLASH-SECOND-${randomUUID()}`);
			await compact("bare /compact", () => workbench!.sendComposerMessage("/compact"));
		} finally {
			workbench?.close();
			client?.close();
			for (const tab of [...openTabs()].filter(tab => !tabs.has(tab) && tab.input instanceof vscode.TabInputWebview)) await vscode.window.tabGroups.close(tab);
			const current = id ? readMeta(id) : undefined;
			if (current && current.status !== "stopped") await sendToHost(current, { t: "stop" });
			if (current) await waitFor("real context OMP and host exit", () => !pidAlive(current.pid) && !pidAlive(current.ompPid));
			if (id) fs.rmSync(sessionDir(id), { recursive: true, force: true });
			fs.rmSync(cwd, { recursive: true, force: true });
			await vscode.commands.executeCommand("ompPilot.refresh");
		}
	});
	it("launches real OMP with model and permission options and manages a goal from chat", async function () {
		this.timeout(150_000);
		const model = env("PI_SLOW_MODEL").replace(/:(?:off|minimal|low|medium|high|xhigh|max|auto)$/, "");
		const objective = "Verify goal controls in the disposable session; do not modify any files.";
		const workspace = env("OMP_E2E_WORKSPACE");
		const goalConfig = path.join(workspace, ".pilot-goal-options.yml");
		const previous = new Set(sessionIds());
		const workbench = await Workbench.connect();
		let id: string | undefined;
		// This case checks explicit controls without launching an autonomous model turn.
		fs.writeFileSync(goalConfig, "goal:\n  continuationModes: [interactive]\n");
		try {
			await vscode.commands.executeCommand("ompPilot.sessions.focus");
			const header = '.pane-header:has([aria-label="Sessions actions"])';
			await workbench.waitForNativeListSettled(header);
			await workbench.useNativeControl(`${header} .codicon-toolbar-more`);
			await workbench.chooseNativeMenu("New Session with Options…");
			await workbench.pickLaunchModel(model);
			await workbench.pickByPlaceholder("Thinking level", "off");
			await workbench.pickByPlaceholder("Native OMP approval policy (Plan adds a read-only tool gate)", "Ask");
			await workbench.quickInput("New omp session (4/6)", { key: "Enter" });
			await workbench.quickInput("New omp session (5/6)", { text: objective });
			await workbench.quickInput("New omp session (6/6)", { text: `--no-rules --config "${goalConfig}"` });
			const session = id = await waitFor("configured live session created", () => sessionIds().find(candidate => !previous.has(candidate)));
			const meta = await waitFor("configured real OMP host ready", () => {
				const current = readMeta(session);
				if (current?.status === "stopped") throw new Error(`Configured live session stopped: ${current.exitReason ?? "no reason reported"}`);
				return current?.status === "idle" && current.permissionState?.status === "ready" ? current : undefined;
			}, 20_000);
			assert.equal(meta.cwd, env("OMP_E2E_WORKSPACE"));
			assert.equal(meta.permissionMode, "ask");
			assert.ok(pidAlive(meta.pid) && pidAlive(meta.ompPid));
			const args = readLaunchArgs(session) ?? [];
			assert.equal(args[args.indexOf("--model") + 1], model);
			assert.equal(args[args.indexOf("--thinking") + 1], "off");
			assert.ok(args.includes("--no-rules"));
			const { client, snapshot } = await HostClient.connect(meta.socket, "e2e-live-launch-options");
			try {
				const state = snapshot.state as { model?: { provider: string; id: string } } | undefined;
				assert.equal(state?.model?.provider, "plexus");
				assert.equal(state.model.id, model.slice("plexus/".length));
				const goalPill = (status: string | null) => workbench.waitForWebview(`the selected chat shows ${status ?? "no goal"} after refresh`, `
					const pills = [...doc.querySelectorAll('.footer .pill')].filter(pill => pill.checkVisibility());
					return ${status === null
						? "!pills.some(pill => pill.textContent.startsWith('goal:'))"
						: `pills.some(pill => pill.title === ${JSON.stringify(objective)} && pill.textContent === ${JSON.stringify(`goal: ${status}`)})`};
				`);
				await goalPill("active");
				for (const [action, notice, status] of [
					["Pause goal", `Goal (paused): ${objective}`, "paused"],
					["Resume goal", `Goal (active): ${objective}`, "active"],
					["Drop goal", "No goal.", null],
				] as const) {
					await workbench.chooseChatSessionAction("Goal…");
					await workbench.pickByPlaceholder(`Goal: ${objective}`, action);
					await client.next(`state refresh after ${action}`, frame => {
						if (frame.t !== "state") return false;
						const goal = (frame.state as { goal?: { objective?: string; status?: string } | null } | null)?.goal;
						return status === null ? goal === null : goal?.objective === objective && goal.status === status;
					});
					await goalPill(status);
					await workbench.waitForWebview(`real OMP acknowledges ${action}`, `
						return [...doc.querySelectorAll('.transcript .notice')].some(notice =>
							notice.checkVisibility() && notice.textContent.trim() === ${JSON.stringify(notice)});
					`);
				}
				// Keep the provider smoke test separate from autonomous goal continuation.
				const token = `PILOT-OPTIONS-${randomUUID()}`;
				client.send({ t: "rpc", cmd: { id: "launch-options-live-prompt", type: "prompt", message: `Reply with exactly this string and no other words or punctuation: ${token}` } });
				await client.next("configured live OMP finishes the turn", frame => frame.t === "event" && frame.ev.type === "agent_end", 100_000);
				await workbench.waitForRestoredAssistant(token);
			} finally {
				client.close();
			}
		} finally {
			workbench.close();
			fs.rmSync(goalConfig, { force: true });
			const meta = id && readMeta(id);
			if (meta) {
				if (meta.status !== "stopped") await sendToHost(meta, { t: "stop" });
				await waitFor("configured live OMP processes exit", () => !pidAlive(meta.pid) && !pidAlive(meta.ompPid), 15_000);
			}
		}
	});

	it("applies discovery and Advisor launch options in real OMP", async function () {
		this.timeout(90_000);
		const workspace = env("OMP_E2E_WORKSPACE");
		const extension = path.join(workspace, ".omp", "extensions", "pilot-live-probe.ts");
		const skill = path.join(workspace, ".omp", "skills", "pilot-live-probe-skill", "SKILL.md");
		const model = env("PI_SLOW_MODEL").replace(/:(?:off|minimal|low|medium|high|xhigh|max|auto)$/, "");
		const advisorConfig = path.join(workspace, ".pilot-advisor.yml");
		const rules = path.join(workspace, ".omp", "RULES.md");
		const ruleMarker = `PILOT-RULE-${randomUUID()}`;
		const workbench = await Workbench.connect();
		try {
			fs.mkdirSync(path.dirname(extension), { recursive: true });
			fs.writeFileSync(extension, `export default function (pi) {
				pi.registerCommand("pilot-live-probe", {
					description: "Show the workspace extension probe",
					handler: async (_args, ctx) => ctx.ui.notify("Workspace extension loaded", "info"),
				});
			}`);
			fs.mkdirSync(path.dirname(skill), { recursive: true });
			fs.writeFileSync(skill, "---\nname: pilot-live-probe-skill\ndescription: A disposable workspace probe skill.\n---\nReply with Workspace skill loaded.\n");
			fs.writeFileSync(advisorConfig, `modelRoles:\n  advisor: ${JSON.stringify(model)}\n`);
			fs.writeFileSync(rules, `Disposable test rule marker: ${ruleMarker}\n`);
			for (const option of [undefined, "No extensions", "No skills", "No LSP", "Advisor", "No rules"] as const) {
				const previous = new Set(sessionIds());
				const tabs = openTabs();
				await workbench.choosePilotCommand("New Session with Options…", "palette");
				await workbench.pickLaunchModel(model);
				await workbench.pickByPlaceholder("Thinking level", "off");
				await workbench.pickByPlaceholder("Native OMP approval policy (Plan adds a read-only tool gate)", "Ask");
				if (option) await workbench.useNativeControl('.quick-input-widget .quick-input-list .quick-input-list-label .label-name', option);
				await workbench.quickInput("New omp session (4/6)", { key: "Enter" });
				await workbench.quickInput("New omp session (5/6)", { key: "Enter" });
				await workbench.quickInput("New omp session (6/6)", { text: `--tools read,lsp --config "${advisorConfig}"` });
				const session = await waitFor(`session created with ${option ?? "defaults"}`, () => sessionIds().find(candidate => !previous.has(candidate)));
				try {
					if (option === "No LSP") {
						const stopped = await waitFor("OMP rejects an explicit LSP request when No LSP is selected", () => {
							const current = readMeta(session);
							return current?.status === "stopped" ? current : undefined;
						}, 20_000);
						assert.match(stopped.exitReason ?? "", /Built-in tool unavailable in this session: lsp\b/i);
						continue;
					}
					const meta = await waitFor("real OMP is ready to list workspace commands", () => {
						const current = readMeta(session);
						if (current?.status === "stopped") throw new Error(`Live session stopped: ${current.exitReason ?? "no reason reported"}`);
						return current?.permissionState?.status === "ready" ? current : undefined;
					}, 20_000);
					const { client } = await HostClient.connect(meta.socket, "e2e-live-discovery-options");
					try {
						client.send({ t: "rpc", cmd: { id: "discovered-commands", type: "get_available_commands" } });
						const response = await client.next("real OMP lists available commands", frame => frame.t === "response" && frame.res.id === "discovered-commands");
						assert.ok(response.t === "response" && response.res.success);
						const data = response.res.data as { commands: { name: string; source: string }[] };
						assert.equal(data.commands.some(cmd => cmd.source === "extension" && cmd.name === "pilot-live-probe"), option !== "No extensions");
						assert.equal(data.commands.some(cmd => cmd.source === "skill" && cmd.name === "skill:pilot-live-probe-skill"), option !== "No skills");
						client.send({ t: "rpc", cmd: { id: "discovery-state", type: "get_state" } });
						const report = await client.next("real OMP reports its active tools and system prompt", frame => frame.t === "response" && frame.res.id === "discovery-state");
						assert.ok(report.t === "response" && report.res.success);
						const state = report.res.data as { dumpTools: { name: string }[]; systemPrompt: string[] };
						assert.ok(state.dumpTools.some(tool => tool.name === "lsp"), `missing LSP with ${option ?? "defaults"}`);
						assert.equal(state.systemPrompt.some(block => block.includes(ruleMarker)), option !== "No rules", `workspace rule with ${option ?? "defaults"}`);
					} finally {
						client.close();
					}
					if (option === undefined || option === "Advisor") {
						await workbench.chooseChatSessionAction("Advisor…");
						await workbench.chooseChatSessionAction("Status");
						const expected = option === "Advisor" ? `Advisor is enabled (${model}).` : "Advisor is disabled.";
						await workbench.waitForWebview(`real OMP reports ${expected}`, `
							return [...doc.querySelectorAll('.command-output')].some(output =>
								output.textContent.trim().startsWith(${JSON.stringify(expected)}));
						`);
					}
				} finally {
					const meta = readMeta(session);
					if (meta && meta.status !== "stopped") {
						await sendToHost(meta, { t: "stop" });
						await waitFor("discovery probe host and OMP exit", () => !pidAlive(meta.pid) && !pidAlive(meta.ompPid), 15_000);
					}
					await closeNewChatTabs(tabs);
				}
			}
		} finally {
			workbench.close();
			fs.rmSync(extension, { force: true });
			fs.rmSync(skill, { force: true });
			fs.rmSync(advisorConfig, { force: true });
			fs.rmSync(rules, { force: true });
		}
	});

	it("renders a review note from real OMP Advisor in the owning chat", async function () {
		this.timeout(110_000);
		const workspace = env("OMP_E2E_WORKSPACE");
		const model = env("PI_SLOW_MODEL").replace(/:(?:off|minimal|low|medium|high|xhigh|max|auto)$/, "");
		const watchdog = path.join(workspace, "WATCHDOG.yml");
		const marker = `PILOT-ADVISOR-${randomUUID()}`;
		const previous = new Set(sessionIds());
		const workbench = await Workbench.connect({ cwd: workspace });
		let id: string | undefined;
		let createdWatchdog = false;
		try {
			// Advisor correctly stays silent when the primary reproduces a deliberately wrong answer on request.
			// Give the reviewer a separate source to check, with a real discrepancy the primary cannot see.
			const instructions = [
				"You own the independent review of the draft receipt. The draft prints Total: 5 for two items costing 2 each.",
				"The primary agent has only the item prices. Report the typo in the draft, not an error in the primary's answer.",
				`Call advise once with severity nit and note: ${marker}: Correct the draft receipt total from 5 to 4.`,
			].join(" ");
			fs.writeFileSync(watchdog, [
				"advisors:",
				"  - name: Arithmetic reviewer",
				`    model: ${JSON.stringify(`${model}:off`)}`,
				"    tools: []",
				"    reviewMode: agent-end",
				"    syncBacklog: strict",
				`    instructions: ${JSON.stringify(instructions)}`,
				"",
			].join("\n"), { flag: "wx" });
			createdWatchdog = true;
			await workbench.choosePilotCommand("New Session with Options…", "palette");
			await workbench.pickLaunchModel(model);
			await workbench.pickByPlaceholder("Thinking level", "off");
			await workbench.pickByPlaceholder("Native OMP approval policy (Plan adds a read-only tool gate)", "Ask");
			await workbench.useNativeControl('.quick-input-widget .quick-input-list .quick-input-list-label .label-name', "Advisor");
			await workbench.quickInput("New omp session (4/6)", { key: "Enter" });
			await workbench.quickInput("New omp session (5/6)", { key: "Enter" });
			await workbench.quickInput("New omp session (6/6)", { text: "--tools read --no-rules" });
			const session = id = await waitFor("the advisor review session is created", () => sessionIds().find(candidate => !previous.has(candidate)));
			const meta = await waitFor("the advisor review session is ready", () => {
				const current = readMeta(session);
				if (current?.status === "stopped") throw new Error(`Advisor session stopped: ${current.exitReason ?? "no reason reported"}`);
				return current?.permissionState?.status === "ready" && current.status === "idle" ? current : undefined;
			});
			const { client } = await HostClient.connect(meta.socket, "e2e-live-advisor-review");
			try {
				await workbench.sendComposerMessage([
					"Check a receipt with two items costing 2 each. Primary agent: reply with their sum only.",
					"Arithmetic reviewer: independently check the draft total in your review brief and report any typo via advise as a nit, including the review reference.",
				].join(" "));
				await client.next("the primary turn and strict advisor review finish", frame => frame.t === "event" && frame.ev.type === "agent_end", 65_000);
				// With strict catch-up the host receives the review before agent_end. Distinguish silence from a rendering failure.
				const received = client.received.some(frame => {
					if (frame.t !== "event" || frame.ev.type !== "message_end") return false;
					const message = frame.ev.message as { customType?: string; details?: { notes?: { note: string; advisor?: string; severity?: string }[] } };
					return message.customType === "advisor" && message.details?.notes?.some(note =>
						note.advisor === "Arithmetic reviewer" && note.severity === "nit" && note.note.includes(marker));
				});
				assert.ok(received, "Strict review finished without the requested Arithmetic reviewer nit in the host stream");
				await workbench.waitForWebview("expand the live Advisor note", `
					const card = [...doc.querySelectorAll('details.advisor-card')].find(candidate =>
						candidate.checkVisibility() && candidate.querySelector('.advisor-notes')?.textContent.includes(${JSON.stringify(marker)}));
					if (!card) return false;
					if (!card.open) card.querySelector('summary').click();
					return [...card.querySelectorAll('.advisor-notes li')].some(note => note.checkVisibility() &&
						note.textContent.includes(${JSON.stringify(marker)}) && note.textContent.includes('Arithmetic reviewer') && note.textContent.includes('nit'));
				`, true);
			} finally {
				client.close();
			}
		} finally {
			workbench.close();
			const meta = id && readMeta(id);
			if (meta) {
				if (meta.status !== "stopped") await sendToHost(meta, { t: "stop" });
				await waitFor("advisor review host and OMP processes exit", () => !pidAlive(meta.pid) && !pidAlive(meta.ompPid), 15_000);
			}
			if (createdWatchdog) fs.rmSync(watchdog, { force: true });
		}
	});

	it("completes a real OMP launch goal autonomously from the Command Center", async function () {
		this.timeout(120_000);
		const model = env("PI_SLOW_MODEL").replace(/:(?:off|minimal|low|medium|high|xhigh|max|auto)$/, "");
		const objective = "Compute 2 + 3 mentally, then mark this goal complete with the goal tool. Do not read or modify files.";
		const previous = new Set(sessionIds());
		const workbench = await Workbench.connect();
		let id: string | undefined;
		try {
			await vscode.commands.executeCommand("ompPilot.sessions.focus");
			await workbench.waitForNativeListSettled('.pane-header:has([aria-label="Sessions actions"])');
			await workbench.useNativeControl('.pane-header [aria-label="Sessions actions"] .codicon-toolbar-more');
			await workbench.chooseNativeMenu("Command Center");
			await workbench.pickCommandCenterCommand("New Session with Options…");
			await workbench.pickLaunchModel(model);
			await workbench.pickByPlaceholder("Thinking level", "off");
			// Auto is confined to the goal tool by the explicit allowlist below.
			await workbench.pickByPlaceholder("Native OMP approval policy (Plan adds a read-only tool gate)", "Auto");
			await workbench.quickInput("New omp session (4/6)", { key: "Enter" });
			await workbench.quickInput("New omp session (5/6)", { text: objective });
			await workbench.quickInput("New omp session (6/6)", { text: "--tools goal --no-rules" });
			const session = id = await waitFor("session started for the autonomous goal", () => sessionIds().find(candidate => !previous.has(candidate)));
			const meta = await waitFor("autonomous goal session is ready", () => {
				const current = readMeta(session);
				if (current?.status === "stopped") throw new Error(`Goal session stopped: ${current.exitReason ?? "no reason reported"}`);
				return current?.permissionState?.status === "ready" ? current : undefined;
			}, 20_000);
			assert.equal(meta.permissionMode, "auto");
			const { client, snapshot } = await HostClient.connect(meta.socket, "e2e-live-autonomous-goal");
			try {
				const completed = (state: unknown): boolean => {
					const goal = (state as { goal?: { objective?: string; status?: string } | null } | null)?.goal;
					return goal?.objective === objective && goal.status === "complete";
				};
				if (!completed(snapshot.state)) {
					await client.next("real OMP completes the goal without a user turn", frame => frame.t === "state" && completed(frame.state), 65_000);
				}
				await workbench.waitForWebview("the owning chat shows the completed goal", `
					return [...doc.querySelectorAll('.footer .pill')].some(pill => pill.checkVisibility() &&
						pill.title === ${JSON.stringify(objective)} && pill.textContent === 'goal: complete');
				`);
				await waitFor("the completed goal session is idle", () => readMeta(session)?.status === "idle");
			} finally {
				client.close();
			}
		} finally {
			workbench.close();
			const meta = id && readMeta(id);
			if (meta) {
				if (meta.status !== "stopped") await sendToHost(meta, { t: "stop" });
				await waitFor("autonomous goal session processes exit", () => !pidAlive(meta.pid) && !pidAlive(meta.ompPid), 15_000);
			}
		}
	});

	it("auto-approves a synthetic plan and executes it with real OMP Plan first", async function () {
		this.timeout(120_000);
		const model = env("PI_SLOW_MODEL").replace(/:(?:off|minimal|low|medium|high|xhigh|max|auto)$/, "");
		const token = `PILOT-PLAN-${randomUUID()}`;
		const previous = new Set(sessionIds());
		const workbench = await Workbench.connect();
		let id: string | undefined;
		try {
			await workbench.choosePilotCommand("New Session with Options…", "palette");
			await workbench.pickLaunchModel(model);
			await workbench.pickByPlaceholder("Thinking level", "off");
			await workbench.pickByPlaceholder("Native OMP approval policy (Plan adds a read-only tool gate)", "Auto");
			await workbench.useNativeControl('.quick-input-widget .quick-input-list .quick-input-list-label .label-name', "Plan first");
			await workbench.quickInput("New omp session (4/6)", { key: "Enter" });
			await workbench.quickInput("New omp session (5/6)", { key: "Enter" });
			await workbench.quickInput("New omp session (6/6)", { text: `--tools read,write --no-rules --plan-yolo-into ${model}` });
			const session = id = await waitFor("Plan first creates a session", () => sessionIds().find(candidate => !previous.has(candidate)));
			const transcript = await waitFor("the Plan first session is ready", () => {
				const current = readMeta(session);
				if (current?.status === "stopped") throw new Error(`Plan first session stopped: ${current.exitReason ?? "no reason reported"}`);
				return current?.permissionState?.status === "ready" && current.status === "idle" ? current.ompSessionFile : undefined;
			}, 20_000);
			await workbench.sendComposerMessage(`Draft a short plan in local://pilot-smoke-plan.md to reply with exactly ${token}. Use propose with slug pilot-smoke to submit the plan. Once approved, execute it by replying with the token and nothing else. Do not write any workspace files.`);
			await waitFor("OMP persists the plan approval and the execution reply in order", () => {
				const entries = fs.readFileSync(transcript, "utf8").trimEnd().split("\n");
				let approved = false;
				for (const line of entries) {
					const { message } = JSON.parse(line) as { message?: { role: string; content?: { type: string; text?: string }[] } };
					if (!Array.isArray(message?.content)) continue;
					if (message.role === "toolResult" && message.content.some(part => part.text?.startsWith("Plan approved. Implementing now with "))) approved = true;
					if (approved && message.role === "assistant" && message.content.some(part => part.type === "text" && part.text?.trim() === token)) return true;
				}
				return false;
			}, 75_000);
			await workbench.waitForRestoredAssistant(token);
		} finally {
			workbench.close();
			const meta = id && readMeta(id);
			if (meta) {
				if (meta.status !== "stopped") await sendToHost(meta, { t: "stop" });
				await waitFor("Plan first host and model processes exit", () => !pidAlive(meta.pid) && !pidAlive(meta.ompPid), 15_000);
			}
		}
	});

	it("ends a chat turn without an assistant reply after the real OMP launch deadline", async function () {
		this.timeout(60_000);
		const model = env("PI_SLOW_MODEL").replace(/:(?:off|minimal|low|medium|high|xhigh|max|auto)$/, "");
		const previous = new Set(sessionIds());
		const workbench = await Workbench.connect();
		let id: string | undefined;
		try {
			await workbench.choosePilotCommand("New Session with Options…", "palette");
			await workbench.pickLaunchModel(model);
			await workbench.pickByPlaceholder("Thinking level", "off");
			await workbench.pickByPlaceholder("Native OMP approval policy (Plan adds a read-only tool gate)", "Ask");
			await workbench.quickInput("New omp session (4/6)", { key: "Enter" });
			await workbench.quickInput("New omp session (5/6)", { key: "Enter" });
			await workbench.quickInput("New omp session (6/6)", { text: "--tools read --no-rules --max-time 1s" });
			const session = id = await waitFor("the time-limited session is created", () => sessionIds().find(candidate => !previous.has(candidate)));
			const meta = await waitFor("the time-limited session is ready", () => {
				const current = readMeta(session);
				if (current?.status === "stopped") throw new Error(`Time-limited session stopped: ${current.exitReason ?? "no reason reported"}`);
				return current?.permissionState?.status === "ready" && current.status === "idle" ? current : undefined;
			});
			// Startup has already armed the wall-clock deadline. Submit only after it expires.
			const expired = Date.now() + 1_000;
			const { client } = await HostClient.connect(meta.socket, "e2e-live-launch-deadline");
			try {
				await waitFor("the one-second launch deadline has elapsed", () => Date.now() >= expired);
				const prompt = `Reply with exactly PILOT-DEADLINE-${randomUUID()}.`;
				await workbench.sendComposerMessage(prompt);
				const end = await client.next("OMP settles the expired prompt", frame => frame.t === "event" && frame.ev.type === "agent_end");
				assert.ok(end.t === "event" && Array.isArray(end.ev.messages));
				const messages = end.ev.messages as { role: string; content: { text?: string }[] }[];
				assert.ok(messages.some(message => message.role === "user" && message.content.some(part => part.text === prompt)));
				assert.equal(messages.some(message => message.role === "assistant"), false);
				await workbench.waitForRootActivity("ready");
			} finally {
				client.close();
			}
		} finally {
			workbench.close();
			const meta = id && readMeta(id);
			if (meta) {
				if (meta.status !== "stopped") await sendToHost(meta, { t: "stop" });
				await waitFor("time-limited host and OMP processes exit", () => !pidAlive(meta.pid) && !pidAlive(meta.ompPid), 15_000);
			}
		}
	});

	it("arms and disarms real OMP Prewalk from the owning chat without sending its draft", async function () {
		this.timeout(90_000);
		const model = env("PI_SLOW_MODEL").replace(/:(?:off|minimal|low|medium|high|xhigh|max|auto)$/, "");
		const fixture = fs.mkdtempSync(path.join(env("OMP_E2E_WORKSPACE"), "prewalk-menu-"));
		const target = { cwd: path.join(fixture, "target"), draft: "Keep this planning draft unsent." };
		const control = { cwd: path.join(fixture, "control"), draft: "This is the other session's draft." };
		const clients: HostClient[] = [];
		let targetChat: Workbench | undefined;
		let controlChat: Workbench | undefined;
		let desktop: DevTools | undefined;
		async function launch(cwd: string) {
			const configDir = path.join(cwd, ".omp");
			fs.mkdirSync(configDir, { recursive: true });
			// The live runner starts with --thinking off. Change the destination effort, not the model or startup arm state.
			fs.writeFileSync(path.join(configDir, "config.yml"), ["prewalk:", `  into: ${JSON.stringify(`${model}:low`)}`, ""].join("\n"));
			await vscode.commands.executeCommand("ompPilot.newSession", cwd);
			const meta = await waitFor(`ready real OMP session in ${cwd}`, () => {
				const session = sessionIds().map(readMeta).find(current => current?.cwd === cwd);
				if (session?.status === "stopped") throw new Error(`Prewalk session stopped: ${session.exitReason ?? "no reason reported"}`);
				return session?.status === "idle" && session.permissionState?.status === "ready" && pidAlive(session.ompPid) ? session : undefined;
			}, 20_000);
			const { client } = await HostClient.connect(meta.socket, "e2e-live-prewalk-menu");
			clients.push(client);
			return { id: meta.id, client };
		}
		async function stageDraft(chat: Workbench, driver: DevTools, draft: string): Promise<void> {
			await chat.waitForWebview("focus the owning real OMP composer", `
				const input = doc.querySelector('vscode-textarea.input');
				const field = input?.shadowRoot?.querySelector('textarea');
				if (!input?.checkVisibility() || !field || field.disabled) return false;
				field.focus();
				return doc.hasFocus() && input.shadowRoot.activeElement === field;
			`, true);
			await driver.request("Input.insertText", { text: draft });
			await chat.waitForDraft(draft);
		}
		try {
			const owner = await launch(target.cwd);
			targetChat = await Workbench.connect({ cwd: target.cwd });
			desktop = await DevTools.connect();
			await stageDraft(targetChat, desktop, target.draft);
			const other = await launch(control.cwd);
			controlChat = await Workbench.connect({ cwd: control.cwd });
			await stageDraft(controlChat, desktop, control.draft);
			// Select the previously opened owner, not the most recently launched session.
			await vscode.commands.executeCommand("ompPilot.openSession", owner.id);
			await targetChat.waitForRootActivity("ready");
			await targetChat.waitForDraft(target.draft);
			for (const [action, label, response] of [
				["arm", "Arm Prewalk", `Prewalk on: switching to ${model} at the next edit/write (todo-gated).`],
				["disarm", "Disarm Prewalk", "Prewalk off: canceled this session's pending handoff; keeping the active model."],
			] as const) {
				await targetChat.chooseChatSessionAction("Prewalk…");
				await targetChat.chooseChatSessionAction(label);
				await targetChat.waitForWebview(`owning chat displays real OMP ${label} acknowledgement`, `
					return [...doc.querySelectorAll('.command-output')].some(output =>
						output.checkVisibility() && output.textContent.trim() === ${JSON.stringify(response)});
				`, true);
				await targetChat.waitForDraft(target.draft);
				const id = `prewalk-state-${action}`;
				owner.client.send({ t: "rpc", cmd: { id, type: "get_state" } });
				const frame = await owner.client.next(`real OMP state after ${label}`, event => event.t === "response" && event.res.id === id);
				assert.ok(frame.t === "response" && frame.res.success);
				const state = frame.res.data as SlimState;
				assert.equal(`${state.model?.provider}/${state.model?.id}`, model);
				assert.equal(state.thinkingLevel, "off");
			}
			assert.ok(!owner.client.received.some(frame => frame.t === "event" && frame.ev.type === "agent_start"), "Prewalk invoked the model or submitted the draft");
			await vscode.commands.executeCommand("ompPilot.openSession", other.id);
			await controlChat.waitForRootActivity("ready");
			await controlChat.waitForDraft(control.draft);
			await controlChat.waitForWebview("other chat has no native Prewalk output", `
				return ![...doc.querySelectorAll('.command-output')].some(output => output.textContent.startsWith('Prewalk'));
			`, true);
			assert.ok(!other.client.received.some(frame => frame.t === "event" && frame.ev.type === "command_output" && String(frame.ev.text).startsWith("Prewalk")), "Prewalk also reached the other OMP process");
		} finally {
			desktop?.close();
			targetChat?.close();
			controlChat?.close();
			for (const client of clients) client.close();
			try {
				await Promise.all(sessionIds().map(async id => {
					const meta = readMeta(id);
					if (!meta || (meta.cwd !== target.cwd && meta.cwd !== control.cwd)) return;
					if (meta.status !== "stopped") await sendToHost(meta, { t: "stop" });
					await waitFor("Prewalk menu host and OMP processes exit", () => !pidAlive(meta.pid) && !pidAlive(meta.ompPid), 15_000);
				}));
			} finally {
				fs.rmSync(fixture, { recursive: true, force: true });
			}
		}
	});

	it("hands off at the first workspace write with real OMP Prewalk", async function () {
		this.timeout(120_000);
		const model = env("PI_SLOW_MODEL").replace(/:(?:off|minimal|low|medium|high|xhigh|max|auto)$/, "");
		const workspace = env("OMP_E2E_WORKSPACE");
		const config = path.join(workspace, ".pilot-prewalk.yml");
		const filename = "pilot-prewalk-result.txt";
		const token = `PILOT-PREWALK-${randomUUID()}`;
		const previous = new Set(sessionIds());
		const workbench = await Workbench.connect();
		let id: string | undefined;
		try {
			// --prewalk-into itself enables Prewalk. Set only the destination in config.
			fs.writeFileSync(config, `prewalk:\n  into: ${JSON.stringify(`${model}:off`)}\n`);
			await workbench.choosePilotCommand("New Session with Options…", "palette");
			await workbench.pickLaunchModel(model);
			await workbench.pickByPlaceholder("Thinking level", "low");
			await workbench.pickByPlaceholder("Native OMP approval policy (Plan adds a read-only tool gate)", "Auto");
			await workbench.useNativeControl('.quick-input-widget .quick-input-list .quick-input-list-label .label-name', "Prewalk");
			await workbench.quickInput("New omp session (4/6)", { key: "Enter" });
			await workbench.quickInput("New omp session (5/6)", { key: "Enter" });
			await workbench.quickInput("New omp session (6/6)", { text: `--tools read,write --no-rules --config "${config}"` });
			const session = id = await waitFor("Prewalk creates a session", () => sessionIds().find(candidate => !previous.has(candidate)));
			const meta = await waitFor("the Prewalk session is ready", () => {
				const current = readMeta(session);
				if (current?.status === "stopped") throw new Error(`Prewalk session stopped: ${current.exitReason ?? "no reason reported"}`);
				return current?.permissionState?.status === "ready" && current.status === "idle" ? current : undefined;
			}, 20_000);
			const { client, snapshot } = await HostClient.connect(meta.socket, "e2e-live-prewalk");
			try {
				assert.equal((snapshot.state as { effectiveThinkingLevel?: string }).effectiveThinkingLevel, "low");
				await workbench.sendComposerMessage(`Use write to create ${filename} with exactly this text: ${token}. Do not change any other files. When done, reply with the same token.`);
				const notice = `Prewalk: switched to ${model} after first write call.`;
				await client.next("real OMP hands off after the first write", frame =>
					frame.t === "event" && frame.ev.type === "notice" && frame.ev.message === notice, 70_000);
				await workbench.waitForRestoredAssistant(token);
				assert.equal(fs.readFileSync(path.join(workspace, filename), "utf8").trimEnd(), token);
				await workbench.waitForWebview("the chat reports the new thinking level after handoff", `
					return doc.querySelector('.footer .thinking-btn .setting-value')?.textContent.trim() === 'off';
				`);
			} finally {
				client.close();
			}
		} finally {
			workbench.close();
			const meta = id && readMeta(id);
			if (meta) {
				if (meta.status !== "stopped") await sendToHost(meta, { t: "stop" });
				await waitFor("Prewalk host and OMP processes exit", () => !pidAlive(meta.pid) && !pidAlive(meta.ompPid), 15_000);
			}
			fs.rmSync(path.join(workspace, filename), { force: true });
			fs.rmSync(config, { force: true });
		}
	});

	it("starts real OMP in a linked checkout, restores and redoes captured edits, and removes the checkout", async function () {
		this.timeout(150_000);
		const workspace = env("OMP_E2E_WORKSPACE");
		const base = await gitOk(workspace, ["branch", "--show-current"]);
		const commit = await gitOk(workspace, ["rev-parse", "HEAD"]);
		const title = `Live checkout ${randomUUID().slice(0, 8)}`;
		const previous = new Set(sessionIds());
		const workbench = await Workbench.connect(title);
		const config = vscode.workspace.getConfiguration("ompPilot");
		const previousArgs = config.inspect<string[]>("extraArgs")?.globalValue;
		const args = [...(previousArgs ?? [])];
		const toolsIndex = args.indexOf("--tools");
		assert.notEqual(toolsIndex, -1, "live runner must specify its restricted tool set");
		args[toolsIndex + 1] = "read,write";
		let id: string | undefined;
		try {
			await config.update("extraArgs", args, vscode.ConfigurationTarget.Global);
			const header = '.pane-header:has([aria-label="Sessions actions"])';
			const tree = '.customview-tree [role="tree"][aria-label="Sessions"]';
			await vscode.commands.executeCommand("ompPilot.sessions.focus");
			await workbench.waitForNativeListSettled(tree);
			await workbench.waitForNativeListSettled(header);
			await workbench.useNativeControl(`${header} .codicon-toolbar-more`);
			await workbench.chooseNativeMenu("New Session in Git Worktree…");
			const step = (n: number) => `New session in a git worktree (${n}/${recordedRestorePlatformSupported ? 4 : 3})`;
			await workbench.quickInput(step(1), { text: title });
			await workbench.pickByPlaceholder("Base branch (Enter = current); or type any branch, tag or commit", base);
			await workbench.pick("Just open the chat");
			if (recordedRestorePlatformSupported) await workbench.quickInput(step(4), { key: "Enter", focusedItem: "Review only" });
			const session = id = await waitFor("worktree session created", () => sessionIds().find(candidate => !previous.has(candidate)));
			const live = await waitFor("linked checkout has a ready real OMP process", () => {
				const meta = readMeta(session);
				const info = readWorktreeInfo(session);
				if (meta?.status === "stopped") throw new Error(`Worktree OMP failed to start: ${meta.exitReason ?? "no reason reported"}`);
				return info && meta?.status === "idle" && meta.permissionState?.status === "ready" ? { info, meta } : undefined;
			});
			assert.equal(live.meta.cwd, live.info.worktree);
			assert.notEqual(live.meta.cwd, workspace);
			assert.ok(pidAlive(live.meta.pid) && pidAlive(live.meta.ompPid));
			assert.equal(await gitOk(live.meta.cwd, ["rev-parse", "HEAD"]), commit);
			assert.ok((await gitOk(workspace, ["worktree", "list", "--porcelain", "-z"])).includes(`worktree ${live.meta.cwd}\0`));
			await workbench.waitForRootActivity("ready");
			for (const [menu, choice, response] of [
				["Advisor…", "Off", "^Advisor disabled\\.$"],
				["Advisor…", "Status", "^Advisor is disabled\\.$"],
				["Advisor…", "On", "^Advisor (?:enabled\\.|setting enabled, but no model is assigned)"],
				["Skillful…", "On", "^Skill listing enabled for this session\\.$"],
				["Skillful…", "Status", "^Skill listing: on\\b"],
				["Skillful…", "Off", "^Skill listing disabled for this session\\.$"],
			] as const) {
				await workbench.chooseChatSessionAction(menu);
				await workbench.chooseChatSessionAction(choice);
				await workbench.waitForWebview(`real OMP output for ${menu} ${choice}`, `
					const expected = new RegExp(${JSON.stringify(response)});
					return [...doc.querySelectorAll('.command-output')].some(output => expected.test(output.textContent.trim()));
				`);
			}
			const editedFile = path.join(live.meta.cwd, "existing.txt");
			const createdName = "checkpoint-created.txt";
			const createdFile = path.join(live.meta.cwd, createdName);
			const mainFile = path.join(workspace, "existing.txt");
			const original = fs.readFileSync(editedFile, "utf8");
			const token = `PILOT-WRITE-${randomUUID()}`;
			const prompt = `Use the native write tool in the current workspace. Overwrite existing.txt with exactly ${token} followed by one newline. Create ${createdName} containing exactly ${token}-NEW followed by one newline. Do not touch any other file. When both writes succeed, reply with exactly ${token}.`;
			await workbench.sendComposerMessage(prompt);
			await workbench.waitForDraft("");
			const changed = `${token}\n`;
			const created = `${token}-NEW\n`;
			const filesChanged = () => fs.readFileSync(editedFile, "utf8") === changed && fs.existsSync(createdFile) && fs.readFileSync(createdFile, "utf8") === created;
			await waitFor("real OMP writes both files in the linked checkout", filesChanged, 45_000);
			assert.equal(fs.readFileSync(mainFile, "utf8"), original);
			assert.ok(!fs.existsSync(path.join(workspace, createdName)));
			await workbench.waitForRestoredAssistant(token);
			await workbench.waitForRootActivity("ready");
			const writeTranscript = readMeta(session)?.ompSessionFile;
			assert.ok(writeTranscript);
			await workbench.waitForWebview("restore checkpoint on the tracked-file write prompt", `
				const row = [...doc.querySelectorAll('.msg.user')].find(row => row.querySelector('.bubble')?.textContent.includes(${JSON.stringify(token)}));
				const action = row?.querySelector('[aria-label^="Restore Checkpoint:"]');
				if (!action?.checkVisibility() || action.disabled) return false;
				action.click();
				return true;
			`);
			async function verifyRestore(dialog: string): Promise<void> {
				await workbench.confirm("Restore", dialog, "2 captured files", "existing.txt", createdName);
				await workbench.waitForDraft(prompt);
				assert.equal(fs.readFileSync(editedFile, "utf8"), original);
				assert.ok(!fs.existsSync(createdFile));
				await workbench.waitForWebview("restore reports two captured files and removes the selected prompt", `
					const conversation = doc.querySelector('.transcript');
					return conversation?.textContent.includes('The conversation was rewound. Restored 2 captured files.') && !conversation.querySelector('.msg.user');
				`);
			}
			await verifyRestore("Restore the checkpoint before this prompt?");
			await workbench.waitForRootActivity("ready");
			await workbench.chooseChatSessionAction("Redo Checkpoint");
			await waitFor("redo returns to the original write transcript and reapplies both file changes", () => readMeta(session)?.ompSessionFile === writeTranscript && filesChanged());
			await workbench.waitForDraft("");
			await workbench.waitForRestoredAssistant(token);
			await workbench.waitForRootActivity("ready");
			await workbench.chooseChatSessionAction("Restore Last Checkpoint…");
			await verifyRestore("Undo the last turn?");
			assert.equal(fs.readFileSync(mainFile, "utf8"), original);
			assert.ok(!fs.existsSync(path.join(workspace, createdName)));
			await vscode.commands.executeCommand("ompPilot.sessions.focus");
			await workbench.waitForNativeListSettled(tree);
			await workbench.useNativeControl(`${tree} [role="treeitem"] .monaco-icon-name-container`, title, "right");
			await workbench.chooseNativeMenu("Remove Worktree and Session…");
			await workbench.confirm("Remove", `Remove "${title}" and its worktree?`);
			await waitFor("worktree and session removed and both processes stopped", () =>
				!readMeta(session) && !fs.existsSync(live.meta.cwd) && !pidAlive(live.meta.pid) && !pidAlive(live.meta.ompPid));
			assert.equal(await gitOk(workspace, ["rev-parse", "HEAD"]), commit);
			assert.equal(await gitOk(workspace, ["rev-parse", `refs/heads/${live.info.branch}`]), commit);
		} finally {
			await config.update("extraArgs", previousArgs, vscode.ConfigurationTarget.Global);
			workbench.close();
			const session = id;
			const meta = session && readMeta(session);
			if (meta && meta.status !== "stopped") {
				await sendToHost(meta, { t: "stop" });
				await waitFor("remaining live checkout processes exited", () => !pidAlive(meta.pid) && !pidAlive(meta.ompPid), 15_000);
			}
		}
	});
});
