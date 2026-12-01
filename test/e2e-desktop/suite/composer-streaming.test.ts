// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import * as vscode from "vscode";
import { type ChatProbe, DevTools } from "./history-probe";
import { HostClient, env, joinEditorGroups, pidAlive, readMeta, sessionIds, waitFor } from "./util";

describe("OMP Pilot composer streaming", function () {
	this.timeout(270_000);

	it("pages the transcript when reattaching during output and after settlement", async () => {
		await joinEditorGroups();
		const title = "Paged transcript reconnect";
		const draft = "Unsent reconnect draft";
		const previous = new Set(sessionIds());
		await vscode.commands.executeCommand("ompPilot.newSession", env("OMP_E2E_WORKSPACE"));
		const session = await waitFor("new reconnect session", () => sessionIds().find(id => !previous.has(id)));
		const meta = await waitFor("ready reconnect host", () => {
			const current = readMeta(session);
			return current?.status === "idle" && current.permissionState?.status === "ready" ? current : undefined;
		});
		const { client } = await HostClient.connect(meta.socket, "e2e-page-reconnect");
		const driver = await DevTools.connect();
		const emit = (id: string, frames: unknown[], isStreaming: boolean) => client.send({ t: "rpc", cmd: { type: "test_emit", id, frames, state: { isStreaming } } });
		const child = (id: string, n: number) => ({ type: "subagent_event", payload: { id, event: { type: "message_end", messageId: `page-${n}`, message: { role: "assistant", content: [{ type: "text", text: `Page finding ${id} ${n}.` }] } } } });
		const root = (n: number) => ({ type: "message_end", messageId: `page-root-${n}`, message: { role: "assistant", content: [{ type: "text", text: `Page root ${n}.` }] } });
		const lifecycle = (id: string, status: string) => ({ type: "subagent_lifecycle", payload: { id, status } });
		// The virtualized "Show later page" button shares this class, but is a transcript row.
		const earlierPage = '.transcript > .earlier-btn:not([data-row-key])';
		interface PanelInitState { timeOrigin: number; initialized: boolean }
		const initState = (panel: ChatProbe) => panel.evaluate<PanelInitState>(`
			const perf = doc.defaultView.performance;
			return { timeOrigin: perf.timeOrigin, initialized: perf.getEntriesByName('omp-pilot:webview:init').length > 0 };
		`);
		const reload = async (panel: ChatProbe, phase: "working" | "settled"): Promise<ChatProbe> => {
			const previousView = await initState(panel);
			assert.ok(previousView?.initialized, `Expected an initialized webview before the ${phase} reload`);
			await panel.detach();
			await vscode.commands.executeCommand("workbench.action.webview.reloadWebviewAction");
			let lastView: PanelInitState | undefined;
			return waitFor(`initialized replacement ${phase} panel`, async () => {
				const replacement = await driver.findChat(title);
				if (!replacement) return undefined;
				let ready = false;
				try {
					lastView = await initState(replacement);
					ready = !!lastView?.initialized && lastView.timeOrigin !== previousView.timeOrigin;
					return ready ? replacement : undefined;
				} finally {
					if (!ready) await replacement.detach();
				}
			}).catch(error => { throw new Error(`${error.message}; previous=${JSON.stringify(previousView)}; current=${JSON.stringify(lastView)}`, { cause: error }); });
		};
		const expectWorkingTail = (panel: ChatProbe, n: number, what: string) => {
			let last: unknown;
			return waitFor(what, async () => {
				const state = await panel.evaluate<{ earlier: boolean; ordered: boolean; owners: boolean; draft: string; focused: boolean; working: boolean; tail: string }>(`
					const n = ${n};
					const input = doc.querySelector('.input');
					const transcript = doc.querySelector('.transcript');
					const text = transcript.textContent;
					const a = text.indexOf('Page finding PageA ' + n + '.'), root = text.indexOf('Page root ' + n + '.'), b = text.indexOf('Page finding PageB ' + n + '.');
					const owners = ['PageA', 'PageB'].every(id => Array.from(transcript.querySelectorAll(':scope > .sa-entry[data-agent-id="' + id + '"]'), row => row.textContent).some(content => content.includes('Page finding ' + id + ' ' + n + '.')));
					return { earlier: !!transcript.querySelector(${JSON.stringify(earlierPage)}), ordered: a >= 0 && a < root && root < b,
						owners, draft: input.value, focused: doc.activeElement === input,
						working: !!doc.querySelector('.stop:not(.hidden)'), tail: text.slice(-240) };
				`);
				last = state;
				return state?.earlier && state.ordered && state.owners && state.draft === draft && state.focused && state.working;
			}).catch(error => { throw new Error(`${error.message}; view=${JSON.stringify(last)}`, { cause: error }); });
		};
		try {
			client.send({ t: "rename", title });
			await waitFor("renamed reconnect host", () => readMeta(session)?.title === title);
			await vscode.commands.executeCommand("ompPilot.openSession", session);
			let panel = await waitFor("visible reconnect session", () => driver.findChat(title));
			await waitFor("initial transcript", async () => (await initState(panel))?.initialized);
			assert.ok(await panel.evaluate<boolean>(`
				const input = doc.querySelector('.input'); const textarea = input.shadowRoot.querySelector('textarea');
				textarea.focus(); textarea.value = ${JSON.stringify(draft)}; textarea.dispatchEvent(new doc.defaultView.Event('input', { bubbles: true, composed: true }));
				return input.value === ${JSON.stringify(draft)};
			`));
			emit("page-wave-1", [{ type: "agent_start" }, lifecycle("PageA", "started"), lifecycle("PageB", "started"),
				...Array.from({ length: 700 }, (_, n) => ({ type: "message_end", messageId: `retained-${n}`, message: { role: "assistant", content: `Retained reconnect evidence ${n}.` } })),
				...Array.from({ length: 80 }, (_, n) => [child("PageA", n), root(n), child("PageB", n)]).flat()], true);
			let lastTail: unknown;
			await waitFor("mixed live tail before reattach", async () => {
				const tail = await panel.evaluate<{ text: string; top: number; height: number; follow: string }>(`
					const transcript = doc.querySelector('.transcript');
					return { text: transcript.textContent.slice(-500), top: transcript.scrollTop, height: transcript.scrollHeight,
						follow: doc.querySelector('.follow-output').ariaPressed };
				`);
				lastTail = tail;
				return tail?.text.includes('Page finding PageB 79.');
			}).catch(error => { throw new Error(`${error.message}; tail=${JSON.stringify(lastTail)}`, { cause: error }); });
			await waitFor("reconnect host is working", () => readMeta(session)?.status === "working");
			panel = await reload(panel, "working");
			await expectWorkingTail(panel, 79, "working reattach preserves tail, draft and focus");
			// The VS Code reload command returns before the new renderer completes init. Assert the
			// replayed tail first so this wave tests live delivery, not another snapshot row.
			emit("page-wave-2", [child("PageA", 80), root(80), child("PageB", 80)], true);
			await expectWorkingTail(panel, 80, "working reattach receives ordered live tail while retaining draft and focus");
			assert.ok(await panel.evaluate<boolean>(`
				const start = doc.querySelector('.header [aria-label="Jump to start"]');
				if (!start?.checkVisibility() || start.disabled || doc.querySelector('.follow-output').ariaPressed !== 'true') return false;
				start.click();
				return true;
			`), "The working reattach must follow before jumping directly to the oldest evidence");
			await waitFor("direct start reaches retained evidence without walking page buttons", () => panel.evaluate<boolean>(`
				const transcript = doc.querySelector('.transcript');
				const first = transcript.querySelector(':scope > .msg:not(.transcript-pinned)');
				return first?.textContent.includes('Retained reconnect evidence 0.') && first.getBoundingClientRect().bottom > transcript.getBoundingClientRect().top
					&& transcript.querySelectorAll(':scope > [data-row-key]').length <= 164 && doc.querySelector('.follow-output').ariaPressed === 'false';
			`));
			await waitFor("scrolling across warm pages preserves the earlier mixed evidence order", () => panel.evaluate<boolean>(`
				const transcript = doc.querySelector('.transcript');
				const text = transcript.textContent;
				const a = text.indexOf('Page finding PageA 0.'), root = text.indexOf('Page root 0.'), b = text.indexOf('Page finding PageB 0.');
				if (a >= 0 && a < root && root < b && transcript.querySelectorAll(':scope > [data-row-key]').length <= 164) return true;
				transcript.scrollTop += transcript.clientHeight;
				transcript.dispatchEvent(new doc.defaultView.Event('scroll'));
				return false;
			`));
			assert.ok(await panel.evaluate<boolean>(`
				const follow = doc.querySelector('.follow-output');
				if (follow.ariaPressed !== 'false') return false;
				follow.click();
				return follow.ariaPressed === 'true';
			`), "The Follow toggle must resume from the older page");
			await waitFor("Follow returns to the live tail before the settled reload", async () => {
				const state = await panel.evaluate<{ following: boolean; gap: number; latestVisible: boolean; draft: string; focused: boolean }>(`
					const transcript = doc.querySelector('.transcript');
					const latest = [...transcript.querySelectorAll(':scope > .sa-entry[data-agent-id="PageB"]:not(.transcript-pinned)')]
						.find(row => row.textContent.includes('Page finding PageB 80.'));
					const bounds = latest?.getBoundingClientRect();
					const top = transcript.getBoundingClientRect().top + transcript.clientTop;
					const input = doc.querySelector('.input');
					return { following: doc.querySelector('.follow-output').ariaPressed === 'true',
						gap: transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop,
						latestVisible: !!bounds && bounds.bottom > top && bounds.bottom <= top + transcript.clientHeight + 1,
						draft: input.value, focused: doc.activeElement === input };
				`);
				lastTail = state;
				return state?.following && state.gap <= 1 && state.latestVisible && state.draft === draft && state.focused;
			}).catch(error => { throw new Error(`${error.message}; tail=${JSON.stringify(lastTail)}`, { cause: error }); });
			emit("page-settled", [lifecycle("PageA", "completed"), lifecycle("PageB", "completed"), { type: "agent_end", messages: [] }, { type: "session_settled" }], false);
			await waitFor("reconnect host settled", () => readMeta(session)?.status === "idle");
			panel = await reload(panel, "settled");
			await waitFor("settled reattach confirms Ready and unsent draft", () => panel.evaluate<boolean>(`
				const input = doc.querySelector('.input');
				return /Ready/.test(doc.querySelector('.footer').textContent) && input.value === ${JSON.stringify(draft)};
			`));
			await waitFor("settled tail can jump directly to earlier evidence", () => panel.evaluate<boolean>(`
				const view = doc.defaultView;
				const start = doc.querySelector('.header [aria-label="Jump to start"]');
				if (!start?.checkVisibility() || start.disabled) return false;
				const holdPage = event => {
					if (event.data?.type !== 'transcriptPage' || event.data.page?.offset !== 0) return;
					event.stopImmediatePropagation();
					view.removeEventListener('message', holdPage, true);
					view.__heldOlderPage = event.data;
				};
				view.addEventListener('message', holdPage, true);
				start.click();
				return true;
			`));
			await waitFor("older page reached the settled webview", () => panel.evaluate<boolean>(`return !!doc.defaultView.__heldOlderPage?.page;`));
			client.send({ t: "rpc", cmd: { type: "new_session", id: "page-reset" } });
			await client.next("host conversation reset", message => message.t === "reset" && message.conversationId !== undefined);
			const replacementTitle = "Reset transcript reconnect";
			client.send({ t: "rename", title: replacementTitle });
			panel = await waitFor("find the renamed conversation after reset", () => driver.findChat(replacementTitle));
			await waitFor("the real session reset replaced the paged conversation", () => panel.evaluate<boolean>(`
				return !!doc.querySelector('.transcript > .empty:not(.hidden)') && !doc.querySelector('.transcript > .earlier-btn');
			`));
			emit("page-new-generation", [{ type: "message_end", messageId: "replacement", message: { role: "assistant", content: [{ type: "text", text: "Replacement generation evidence." }] } }], false);
			await waitFor("new generation evidence rendered", () => panel.evaluate<boolean>(`return doc.querySelector('.transcript').textContent.includes('Replacement generation evidence.');`));
			assert.ok(await panel.evaluate<boolean>(`
				const view = doc.defaultView;
				const page = view.__heldOlderPage;
				delete view.__heldOlderPage;
				view.dispatchEvent(new view.MessageEvent('message', { data: page }));
				await new Promise(resolve => view.requestAnimationFrame(() => view.requestAnimationFrame(resolve)));
				const transcript = doc.querySelector('.transcript');
				return !transcript.querySelector('.earlier-btn') && !transcript.textContent.includes('Retained reconnect evidence')
					&& !transcript.textContent.includes('Page finding') && transcript.textContent.includes('Replacement generation evidence.');
			`), "A delayed page must not revive the old conversation or erase new receipts");
		} finally {
			driver.close();
			client.send({ t: "stop" });
			client.close();
			await waitFor("reconnect fixture host and OMP stopped", () => {
				const current = readMeta(session);
				return current?.status === "stopped" && !pidAlive(current.pid) && (!current.ompPid || !pidAlive(current.ompPid));
			});
		}
	});

	it("orders reset and recovers from reload with a saturated event window", async () => {
		const title = "Saturated transcript window";
		await joinEditorGroups();
		const previous = new Set(sessionIds());
		await vscode.commands.executeCommand("ompPilot.newSession", env("OMP_E2E_WORKSPACE"));
		const session = await waitFor("new saturated-window session", () => sessionIds().find(id => !previous.has(id)));
		const meta = await waitFor("ready saturated-window host", () => {
			const current = readMeta(session);
			return current?.status === "idle" && current.permissionState?.status === "ready" ? current : undefined;
		});
		const { client } = await HostClient.connect(meta.socket, "e2e-saturated-window");
		let driver: DevTools | undefined;
		const emit = async (id: string) => {
			client.send({ t: "rpc", cmd: { type: "test_emit", id, frames: [
				{ type: "message_end", messageId: id, message: { role: "assistant", content: id } },
			] } });
			const reply = await client.next(id, msg => msg.t === "response" && msg.res.id === id);
			assert.ok(reply.t === "response" && reply.res.success, `Host did not accept ${id}`);
		};
		try {
			client.send({ t: "rename", title });
			await waitFor("renamed saturated-window host", () => readMeta(session)?.title === title);
			await vscode.commands.executeCommand("ompPilot.openSession", session);
			const devtools = driver = await DevTools.connect();
			const attach = () => waitFor("visible saturated-window panel", () => devtools.findChat(title));
			let panel = await attach();
			await waitFor("initial saturated-window snapshot", () => panel.evaluate<boolean>(`return !!doc.defaultView.performance.getEntriesByName('omp-pilot:webview:init').length;`));
			const trace = () => panel.evaluate<string[]>(`return doc.defaultView.__saturatedWindow?.trace;`);
			for (const mode of ["release", "reload"] as const) {
				const heldId = `saturated-${mode}-old`;
				const queued = `saturated-${mode}-queued-old`;
				const replacement = `saturated-${mode}-new`;
				assert.ok(await panel.evaluate<boolean>(`
					const view = doc.defaultView;
					const held = new Map(), trace = [], deliveries = [];
					const marker = frame => typeof frame.messageId === 'string' ? frame.messageId.split(':').at(-1) : undefined;
					const capture = event => {
						const data = event.data;
						if (data?.type === 'reset') {
							if (trace.at(-1) !== 'reset') trace.push('reset');
							const page = data.transcriptPage;
							deliveries.push({ reset: data.conversationId, generation: page?.generation, watermark: page?.watermark,
								messages: (page?.messages ?? data.messages).map(marker) });
						}
						if (data?.type === 'events') for (const [i, frame] of data.events.entries()) {
							const id = marker(frame);
							if (!id?.startsWith('saturated-${mode}-')) continue;
							trace.push(id);
							deliveries.push({ id, receipt: data.transcriptReceipts?.[i] });
						}
					};
					view.__pilotHoldEventAck = (receipt, events, send) => {
						if (!events.some(frame => marker(frame) === ${JSON.stringify(heldId)})) return false;
						held.set(receipt, send);
						return true;
					};
					view.addEventListener('message', capture, true);
					view.__saturatedWindow = {
						trace,
						deliveries,
						receipts: () => [...held.keys()],
						release() {
							delete view.__pilotHoldEventAck;
							for (const send of held.values()) send();
							held.clear();
						},
						dispose: () => view.removeEventListener('message', capture, true),
					};
					return true;
				`));
				await emit(heldId);
				await waitFor(`hold the single batch containing ${heldId}`, () => panel.evaluate<boolean>(`
					return doc.defaultView.__saturatedWindow.receipts().length === 1;
				`));
				await emit(queued);
				client.send({ t: "rpc", cmd: { type: "new_session", id: `reset-${mode}` } });
				await client.next("host conversation reset", msg => msg.t === "reset" && msg.conversationId !== undefined);
				client.send({ t: "rename", title });
				await waitFor("stable title after saturated reset", () => readMeta(session)?.title === title);
				await emit(replacement);
				// Give an incorrect unconstrained panel time to flush queued messages (normal flush: 40 ms).
				await sleep(160);
				assert.deepEqual(await trace(), [heldId], "Queued events and reset must stay behind the unacknowledged batch");
				if (mode === "release") {
					await panel.evaluate(`doc.defaultView.__saturatedWindow.release();`);
					await waitFor("replacement event after acknowledgement", async () => (await trace())?.includes(replacement));
					assert.deepEqual(await trace(), [heldId, queued, "reset", replacement]);
				} else {
					// Leave the old batch unacknowledged. The new renderer cannot release it.
					await vscode.commands.executeCommand("workbench.action.webview.reloadWebviewAction");
					panel = await attach();
					await waitFor("replacement renderer snapshot", () => panel.evaluate<boolean>(`
						return !doc.defaultView.__saturatedWindow && !!doc.defaultView.performance.getEntriesByName('omp-pilot:webview:init').length;
					`));
				}
				await waitFor(`${mode}: replacement output is visible before more live output`, () => panel.evaluate<boolean>(`
					return doc.querySelector('.transcript').textContent.includes(${JSON.stringify(replacement)});
				`)).catch(async error => {
					const state = await panel.evaluate(`
						const transcript = doc.querySelector('.transcript');
						return { deliveries: doc.defaultView.__saturatedWindow?.deliveries,
							text: transcript.textContent, rows: [...transcript.querySelectorAll('[data-row-key]')].map(row => row.dataset.rowKey),
							follow: doc.querySelector('.follow-output').ariaPressed, hidden: doc.hidden,
							viewport: transcript.getBoundingClientRect().toJSON() };
					`);
					throw new Error(`${error.message}; webview=${JSON.stringify(state)}`, { cause: error });
				});
				const fresh = `saturated-${mode}-fresh`;
				await emit(fresh);
				await waitFor(`${mode}: new generation receives fresh live output`, () => panel.evaluate<boolean>(`
					const text = doc.querySelector('.transcript').textContent;
					return text.includes(${JSON.stringify(replacement)}) && text.includes(${JSON.stringify(fresh)}) &&
						!text.includes(${JSON.stringify(heldId)}) && !text.includes(${JSON.stringify(queued)});
				`)).catch(async error => {
					const transcript = await panel.evaluate<string>(`return doc.querySelector('.transcript').textContent;`);
					throw new Error(`${error instanceof Error ? error.message : error}; transcript: ${JSON.stringify(transcript)}`);
				});
				if (mode === "release") await panel.evaluate(`doc.defaultView.__saturatedWindow.dispose();`);
			}
		} finally {
			driver?.close();
			client.send({ t: "stop" });
			client.close();
			await waitFor("saturated-window fixture host and OMP stopped", () => {
				const current = readMeta(session);
				return current?.status === "stopped" && !pidAlive(current.pid) && (!current.ompPid || !pidAlive(current.ompPid));
			});
		}
	});
});
