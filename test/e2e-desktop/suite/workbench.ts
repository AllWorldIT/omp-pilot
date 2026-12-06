// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as fs from "node:fs";
import * as vscode from "vscode";
import { env, waitFor } from "./util";

interface Reply {
	id?: number;
	result?: {
		result?: { value?: unknown };
		exceptionDetails?: unknown;
		targetInfos?: { targetId: string; type: string; url: string }[];
		sessionId?: string;
		frameTree?: { childFrames?: { frame: { id: string; url: string } }[] };
		executionContextId?: number;
		backendNodeId?: number;
		model?: { content: number[] };
	};
	error?: { message: string };
}

interface ChatFrame {
	frameId: string;
	evaluate(body: string): Promise<unknown>;
	detach?(): Promise<void>;
}

interface LiveSubtaskPhase {
	ingress: string[];
	applied: string[];
	backlog: number;
	peakBacklog: number;
	frameSamples: number;
	maxFrameGapMs: number;
	p95FrameGapMs: number;
}

interface LiveSubtaskObservation {
	phases: LiveSubtaskPhase[];
	completed: { id: string; status: string }[];
	assistant: { id: string; headings: string[] }[];
	outputs: { id: string; text: string }[];
	finishedTools: string[];
	liveTail: { id: string; text: string } | null;
	peakMountedRows: number;
	runningTasks: boolean;
	hidden: boolean;
	resets: number;
	scan: string;
}

// Shared checks for the two rendered rule segments and their accessible, visible label.
function dividerChecks(label: string, style: "dashed" | "solid", themeColor: string): string {
	return `
		if (!rule?.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || rule.innerText !== ${JSON.stringify(label)}
			|| rule.getAttribute('role') !== 'separator' || rule.getAttribute('aria-label') !== ${JSON.stringify(label)}) return false;
		const probe = doc.createElement('span');
		probe.style.color = ${JSON.stringify(`color-mix(in srgb, var(${themeColor}) 50%, transparent)`)};
		rule.append(probe);
		const expectedColor = getComputedStyle(probe).color;
		probe.remove();
		if (!['::before', '::after'].every(side => {
			const style = getComputedStyle(rule, side);
			return style.borderTopWidth === '2px' && style.borderTopStyle === ${JSON.stringify(style)}
				&& style.borderTopColor === expectedColor && parseFloat(style.width) > 0;
		})) return false;
	`;
}

/** Inspect and drive the isolated workbench without replacing the VS Code API. */
export class Workbench {
	private seq = 0;

	private constructor(private readonly ws: WebSocket, private readonly chatTarget?: string | { cwd: string }) {}

	static async connect(chatTarget?: string | { cwd: string }): Promise<Workbench> {
		const url = await waitFor("isolated workbench debugging socket", async () => {
			const port = Number(fs.readFileSync(env("OMP_E2E_DEVTOOLS"), "utf8").split("\n", 1)[0]);
			if (!Number.isInteger(port) || port < 1 || port > 65535) return;
			const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) });
			const pages = (await response.json()) as { url: string; webSocketDebuggerUrl: string }[];
			return pages.find(p => p.url.startsWith("vscode-file://") && p.url.includes("/workbench/"))?.webSocketDebuggerUrl;
		});
		const ws = new WebSocket(url);
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		ws.addEventListener("open", () => resolve(), { once: true });
		ws.addEventListener("error", () => reject(new Error("Could not connect to the isolated workbench")), { once: true });
		await promise;
		const workbench = new Workbench(ws, chatTarget);
		await workbench.request("Page.bringToFront", {});
		return workbench;
	}

	private request(method: string, params: Record<string, unknown>, sessionId?: string): Promise<Reply["result"]> {
		const id = ++this.seq;
		const { promise, resolve, reject } = Promise.withResolvers<Reply["result"]>();
		const cleanup = () => {
			clearTimeout(timer);
			this.ws.removeEventListener("message", receive);
		};
		const receive = (event: MessageEvent) => {
			const reply = JSON.parse(String(event.data)) as Reply;
			if (reply.id !== id) return;
			cleanup();
			if (reply.error || reply.result?.exceptionDetails) reject(new Error(`${method} failed: ${JSON.stringify(reply.error ?? reply.result?.exceptionDetails)}`));
			else resolve(reply.result);
		};
		const timer = setTimeout(() => {
			cleanup();
			reject(new Error(`Timed out: ${method}`));
		}, 3000);
		this.ws.addEventListener("message", receive);
		this.ws.send(JSON.stringify({ id, method, params, sessionId }));
		return promise;
	}

	private async click(selector: string, label: string, details: string[] = []): Promise<void> {
		const expression = `(() => {
			const button = [...document.querySelectorAll(${JSON.stringify(selector)})].find(element =>
				element.textContent.trim() === ${JSON.stringify(label)} && element.checkVisibility());
			if (!button) return;
			const dialog = button.closest('.monaco-dialog-box');
			if (!${JSON.stringify(details)}.every(detail => dialog?.textContent.includes(detail))) return;
			const { x, y, width, height } = button.getBoundingClientRect();
			const point = { x: x + width / 2, y: y + height / 2 };
			if (button.contains(document.elementFromPoint(point.x, point.y))) return point;
		})()`;
		const point = await waitFor(`visible workbench control “${label}”${details.length ? ` with ${details.join(", ")}` : ""}`, async () => {
			const result = await this.request("Runtime.evaluate", { expression, returnByValue: true });
			return result?.result?.value as { x: number; y: number } | undefined;
		}, 7_000).catch(async (error: unknown) => {
			const expression = "[...document.querySelectorAll('.monaco-dialog-box, .notification-toast-container, .quick-input-widget')].filter(e => e.checkVisibility()).map(e => e.innerText)";
			const result = await this.request("Runtime.evaluate", { expression, returnByValue: true });
			throw new Error(`${String(error)}; visible workbench prompts: ${JSON.stringify(result?.result?.value)}`);
		});
		for (const type of ["mousePressed", "mouseReleased"]) {
			await this.request("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
		}
	}

	private nativeControls(selector: string): string {
		const query = JSON.stringify(selector);
		if (!selector.startsWith(".monaco-menu")) return `[...document.querySelectorAll(${query})]`;
		// Toolbar popovers can render their context menu in a shadow root, unlike editor context menus.
		return `(() => {
			const controls = [...document.querySelectorAll(${query})];
			for (const node of document.querySelectorAll('*')) {
				if (node.shadowRoot) controls.push(...node.shadowRoot.querySelectorAll(${query}));
			}
			return controls;
		})()`;
	}

	private nativeControl(selector: string, label?: string): string {
		return `${this.nativeControls(selector)}.find(element =>
			element.checkVisibility() && (${label === undefined} || [element.getAttribute('aria-label'), element.getAttribute('title'), element.textContent.trim()].includes(${JSON.stringify(label ?? "")})))`;
	}

	async waitForNativeControl(selector: string, label: string, visible = true): Promise<void> {
		const expression = `!!(${this.nativeControl(selector, label)})`;
		await waitFor(`workbench control “${label}” to be ${visible ? "visible" : "absent"}`, async () => {
			const result = await this.request("Runtime.evaluate", { expression, returnByValue: true });
			return result?.result?.value === visible;
		}, 7_000);
	}

	/** Give the chat the available sidebar height without changing its webview layout. */
	async withRoomForSidebarChat(run: () => Promise<void>): Promise<void> {
		const togglePane = async (label: string, expanded: boolean): Promise<boolean> => {
			const selector = `.part.sidebar .pane-header[aria-expanded="${expanded}"] h3.title`;
			const expression = `(() => {
				const title = ${this.nativeControl(selector, label)};
				if (!title) return false;
				title.click(); return true;
			})()`;
			const result = await this.request("Runtime.evaluate", { expression, returnByValue: true });
			return result?.result?.value === true;
		};
		const collapsed: string[] = [];
		try {
			for (const label of ["Sessions", "Tasks"]) {
				if (await togglePane(label, true)) collapsed.push(label);
			}
			await run();
		} finally {
			// Closing Chat can expand its neighbors. Restore only panes still collapsed.
			for (const label of collapsed) await togglePane(label, false);
		}
	}

	async waitForSessionUnread(title: string, unread: boolean): Promise<void> {
		const expression = `(() => {
			const labels = document.querySelectorAll('.customview-tree [role="tree"][aria-label="Sessions"] [role="treeitem"] .label-name');
			const label = [...labels].find(label => label.checkVisibility() && label.textContent === ${JSON.stringify(title)});
			const row = label?.closest('[role="treeitem"]');
			return !!row && !!row.querySelector('.label-description')?.textContent.includes('● new') === ${unread};
		})()`;
		await waitFor(`Sessions marks “${title}” as ${unread ? "unread" : "read"}`, async () => {
			const result = await this.request("Runtime.evaluate", { expression, returnByValue: true });
			return result?.result?.value === true;
		}, 7_000);
	}

	async waitForNativeListSettled(selector: string): Promise<void> {
		const result = await this.request("Runtime.evaluate", {
			expression: `(() => {
				const list = document.querySelector(${JSON.stringify(selector)});
				if (!list?.checkVisibility()) return false;
				const { promise, resolve } = Promise.withResolvers();
				const complete = ready => { observer.disconnect(); clearTimeout(quiet); clearTimeout(deadline); resolve(ready); };
				// VS Code debounces tree provider refreshes. An old row can remain
				// visible while its command handle is being replaced.
				const arm = () => setTimeout(() => complete(list.isConnected), 300);
				let quiet = arm();
				const deadline = setTimeout(() => complete(false), 2000);
				const observer = new MutationObserver(() => { clearTimeout(quiet); quiet = arm(); });
				observer.observe(list, { childList: true, subtree: true });
				return promise;
			})()`,
			awaitPromise: true,
			returnByValue: true,
		});
		if (result?.result?.value !== true) throw new Error(`Workbench list did not settle: ${selector}`);
	}

	async expandNativeTreeRow(selector: string, label: string): Promise<void> {
		const expression = `(() => {
			const row = (${this.nativeControl(selector, label)})?.closest('[role="treeitem"]');
			if (row?.getAttribute('aria-expanded') === 'true') return true;
			const twistie = row?.querySelector('.monaco-tl-twistie.collapsed');
			if (row?.getAttribute('aria-expanded') === 'false' && twistie?.checkVisibility()) twistie.click();
			return false;
		})()`;
		await waitFor(`expanded tree row “${label}”`, async () => {
			const result = await this.request("Runtime.evaluate", { expression, returnByValue: true });
			return result?.result?.value === true;
		}, 7_000);
	}

	async waitForNativeChild(selector: string, parent: string, child: string): Promise<void> {
		const expression = `(() => {
			const labels = ${this.nativeControls(selector)}.filter(element => element.checkVisibility());
			const index = labels.findIndex(element => element.textContent.trim() === ${JSON.stringify(parent)});
			if (index < 0) return false;
			const level = element => Number(element.closest('[role="treeitem"]')?.getAttribute('aria-level'));
			const parentLevel = level(labels[index]);
			for (const element of labels.slice(index + 1)) {
				const childLevel = level(element);
				if (childLevel <= parentLevel) break;
				if (childLevel === parentLevel + 1 && element.textContent.trim() === ${JSON.stringify(child)}) return true;
			}
			return false;
		})()`;
		await waitFor(`tree row “${parent}” contains “${child}”`, async () => {
			const result = await this.request("Runtime.evaluate", { expression, returnByValue: true });
			return result?.result?.value === true;
		}, 7_000);
	}

	async waitForNativeOrder(selector: string, labels: string[]): Promise<void> {
		const expression = `[...document.querySelectorAll(${JSON.stringify(selector)})]
			.filter(element => element.checkVisibility())
			.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
			.map(element => element.textContent.trim())`;
		let actual: string[] | undefined;
		await waitFor(`workbench rows in order: ${labels.join(", ")}`, async () => {
			const result = await this.request("Runtime.evaluate", { expression, returnByValue: true });
			actual = result?.result?.value as string[] | undefined;
			return actual?.filter(label => labels.includes(label)).join("\n") === labels.join("\n");
		}, 7_000).catch((error: unknown) => {
			throw new Error(`${String(error)}; visible rows: ${JSON.stringify(actual)}`, { cause: error });
		});
	}

	async useNativeControl(selector: string, label?: string, action: "left" | "right" | "hover" = "left", modifiers = 0): Promise<void> {
		const expression = `(() => {
			const element = ${this.nativeControl(selector, label)};
			if (!element) return;
			// Scroll the row, not its potentially clipped label. Scrolling a label can
			// shift the list's horizontal viewport in a narrow sidebar.
			const row = element.matches('.monaco-icon-name-container') ? element.closest('[role="treeitem"]') : null;
			const target = row ?? element;
			target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
			const { left, right, top, bottom } = target.getBoundingClientRect();
			const x = Math.min(right, innerWidth) - Math.max(left, 0);
			const y = Math.min(bottom, innerHeight) - Math.max(top, 0);
			if (x <= 0 || y <= 0) return;
			if (row && ${action === "right"}) {
				// Address the exact rendered row even if list chrome overlaps the label.
				const point = { x: Math.max(left, 0) + x / 2, y: Math.max(top, 0) + y / 2 };
				element.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true,
					button: 2, clientX: point.x, clientY: point.y }));
				return { ...point, dispatched: true };
			}
			for (const fraction of [0.45, 0.3, 0.6, 0.15, 0.8]) {
				const point = { x: Math.max(left, 0) + x * fraction, y: Math.max(top, 0) + y / 2 };
				const hit = target.getRootNode().elementFromPoint(point.x, point.y);
				if (!target.contains(hit) || (row && hit.closest('.monaco-tl-twistie, .actions'))) continue;
				if (${action === "left" && modifiers === 0} && element.matches('.action-label') && element.closest('[role="treeitem"]')) {
					// A tree refresh can replace the hovered action between CDP press and release.
					element.click();
					return { ...point, dispatched: true };
				}
				return point;
			}
		})()`;
		const point = await waitFor(`pointer target ${label ? `“${label}” in ` : ""}${selector}`, async () => {
			const result = await this.request("Runtime.evaluate", { expression, returnByValue: true });
			return result?.result?.value as { x: number; y: number; dispatched?: true } | undefined;
		}, 7_000);
		if (point.dispatched) return;
		await this.request("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
		if (action === "hover") return;
		await this.request("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: action, buttons: action === "left" ? 1 : 2, clickCount: 1, modifiers });
		await this.request("Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button: action, buttons: 0, clickCount: 1, modifiers });
	}

	async activateNativeControlWithKeyboard(selector: string): Promise<void> {
		const expression = `(() => {
			const element = ${this.nativeControl(selector)};
			if (!element) return false;
			element.focus();
			return document.activeElement === element;
		})()`;
		await waitFor(`keyboard focus on ${selector}`, async () => {
			const result = await this.request("Runtime.evaluate", { expression, returnByValue: true });
			return result?.result?.value === true;
		}, 7_000);
		await this.pressQuickInputKey("Enter");
	}

	async commitInSourceControl(repository: string, message: string): Promise<void> {
		const selector = await waitFor(`Source Control message field for ${repository}`, async () => {
			const reply = await this.request("Runtime.evaluate", {
				expression: `(() => {
					const provider = [...document.querySelectorAll('.scm-view .scm-provider')].find(el =>
						el.querySelector('.label-name')?.textContent.trim() === ${JSON.stringify(repository)});
					const row = provider?.closest('.monaco-list-row')?.nextElementSibling;
					if (!row?.querySelector('.scm-editor .monaco-editor')) return;
					return '.scm-view .monaco-list-row[data-index=' + JSON.stringify(row.dataset.index) + '] .scm-editor .monaco-editor';
				})()`, returnByValue: true,
			});
			return reply?.result?.value as string | undefined;
		}, 7_000);
		await this.useNativeControl(selector);
		await this.request("Input.insertText", { text: message });
		const modifiers = process.platform === "darwin" ? 4 : 2;
		for (const type of ["rawKeyDown", "keyUp"]) {
			await this.request("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers });
		}
	}

	async chooseNativeMenu(label: string): Promise<void> {
		try {
			const selector = '.monaco-menu .action-label';
			await this.waitForNativeControl(selector, label);
			const result = await this.request("Runtime.evaluate", {
				expression: `(async () => {
					const label = ${this.nativeControl(selector, label)};
					const row = label?.closest('.action-item');
					if (!row || row.classList.contains('disabled')) return false;
					// The workbench attaches this handler 100 ms after rendering a menu
					// to avoid activating it with the release that opened the menu.
					await new Promise(resolve => setTimeout(resolve, 110));
					if (!row.isConnected || !label.checkVisibility()) return false;
					label.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
					return true;
				})()`,
				awaitPromise: true,
				returnByValue: true,
			});
			if (result?.result?.value !== true) throw new Error(`Menu item “${label}” disappeared before activation`);
		} catch (error) {
			const result = await this.request("Runtime.evaluate", {
				expression: `${this.nativeControls('.monaco-menu .action-label')}.filter(item => item.checkVisibility()).map(item => item.textContent.trim())`,
				returnByValue: true,
			});
			throw new Error(`${String(error)}; visible menu items: ${JSON.stringify(result?.result?.value)}`, { cause: error });
		}
	}

	async nativeContext(): Promise<unknown> {
		const chat = await this.findChat("return true;", false);
		let chatView: unknown;
		if (chat) {
			try {
				chatView = await chat.evaluate(`return { title: doc.querySelector('.header > .title')?.textContent, composer: doc.querySelector('vscode-textarea.input')?.checkVisibility(), activeWidth: frame.clientWidth, activeHeight: frame.clientHeight };`);
			} finally {
				await chat.detach?.();
			}
		}
		const result = await this.request("Runtime.evaluate", {
			expression: `({
				focused: document.activeElement?.outerHTML.slice(0, 400),
				pickers: [...document.querySelectorAll('.quick-input-widget input')].filter(input => input.checkVisibility()).map(input => input.placeholder),
				dialogs: [...document.querySelectorAll('.monaco-dialog-box')].filter(el => el.checkVisibility()).map(el => el.innerText),
				selectedSessionsRows: [...document.querySelectorAll('.customview-tree [role="tree"][aria-label="Sessions"] [role="treeitem"][aria-selected="true"]')].filter(row => row.checkVisibility()).map(row => row.innerText),
				notifications: [...document.querySelectorAll('.notification-toast-container .notification-list-item-message')].filter(item => item.checkVisibility()).map(item => item.textContent),
				sidebar: [...document.querySelectorAll('.part.sidebar .pane-header')].map(header => header.innerText.trim()),
				webviews: [...document.querySelectorAll('iframe.webview')].map(frame => [frame.title, frame.checkVisibility()]),
			})`,
			returnByValue: true,
		});
		return { workbench: result?.result?.value, chatView };
	}

	async pressPilotShortcut(key: "e" | "k" | "o" | "p"): Promise<void> {
		await this.request("Page.bringToFront", {});
		if (key === "p") {
			const focus = await this.request("Runtime.evaluate", {
				expression: "!!document.activeElement?.closest('.integrated-terminal, iframe.webview')", returnByValue: true,
			});
			if (focus?.result?.value === true) await vscode.commands.executeCommand("workbench.action.focusTitleBar");
		}
		// CDP modifier bits: Alt = 1, Ctrl = 2, Meta = 4.
		const modifiers = 1 | (process.platform === "darwin" ? 4 : 2);
		const letter = key.toUpperCase();
		for (const type of ["rawKeyDown", "keyUp"]) {
			await this.request("Input.dispatchKeyEvent", { type, key, code: `Key${letter}`, windowsVirtualKeyCode: letter.charCodeAt(0), modifiers });
		}
	}

	async insertText(text: string): Promise<void> {
		await this.request("Input.insertText", { text });
	}

	waitForComposerFocus(): Promise<void> {
		return this.waitForChat("composer owns workbench keyboard focus", `
			const input = doc.querySelector('vscode-textarea.input');
			const field = input?.shadowRoot?.querySelector('textarea');
			return !!field && doc.hasFocus() && doc.activeElement === input && input.shadowRoot.activeElement === field;
		`);
	}

	async clearDraft(): Promise<void> {
		await this.waitForChat("focus and select the draft to clear", `
			const input = doc.querySelector('vscode-textarea.input');
			const field = input?.shadowRoot?.querySelector('textarea');
			if (!input?.checkVisibility() || !field || field.disabled) return false;
			field.focus();
			field.select();
			return doc.hasFocus() && input.shadowRoot.activeElement === field;
		`);
		for (const type of ["rawKeyDown", "keyUp"]) {
			await this.request("Input.dispatchKeyEvent", { type, key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
		}
		await this.waitForDraft("");
	}

	async waitForDraft(text: string): Promise<void> {
		let actual: unknown;
		await waitFor(`draft ${JSON.stringify(text)}`, async () => {
			const body = `
				const input = doc.querySelector('vscode-textarea.input');
				return input?.checkVisibility() ? { draft: input.value } : false;
			`;
			const chat = await this.findChat("return !!doc.querySelector('vscode-textarea.input')?.checkVisibility();");
			if (!chat) return false;
			const result = await chat.evaluate(body);
			actual = result && typeof result === "object" && "draft" in result ? result.draft : undefined;
			await chat.detach?.();
			return actual === text;
		}, 10_000).catch((error: unknown) => {
			throw new Error(`${String(error)}; actual draft: ${JSON.stringify(actual)}`, { cause: error });
		});
	}

	waitForMentionPills(...paths: string[]): Promise<void> {
		const expected = paths.map(reference => {
			const parent = reference.replace(/[\\/]+$/, "").split(/[\\/]/);
			const label = parent.pop();
			return { reference, label, location: parent.join("/") };
		});
		return this.waitForChat(`composer pills above the textarea: ${JSON.stringify(paths)}`, `
			const box = doc.querySelector('.composer .input-box');
			const input = box?.querySelector('vscode-textarea.input');
			if (!input?.checkVisibility()) return false;
			const inputTop = input.getBoundingClientRect().top;
			const pills = [...box.querySelectorAll('.mention-chips .mchip')];
			const expected = ${JSON.stringify(expected)};
			return pills.length === expected.length && pills.every((pill, index) => {
				const { reference, label, location } = expected[index];
				const remove = pill.querySelector('[aria-label^="Remove @"]');
				const parent = (pill.querySelector('.draft-context-location')?.textContent ?? '').replaceAll('\\\\', '/');
				return pill.title === reference && pill.querySelector('.draft-context-label')?.textContent === label
					&& parent === location && remove?.getAttribute('aria-label') === 'Remove @' + reference
					&& pill.checkVisibility() && pill.getBoundingClientRect().bottom <= inputTop;
			});
		`);
	}

	placeDraftCaretAtEnd(draft: string): Promise<void> {
		return this.waitForChat("caret at the end of the existing draft", `
			const input = doc.querySelector('vscode-textarea.input');
			const field = input?.wrappedElement;
			if (!field || input.value !== ${JSON.stringify(draft)}) return false;
			field.setSelectionRange(field.value.length, field.value.length);
			return true;
		`);
	}

	async waitForNotification(text: string): Promise<void> {
		const expression = `[...document.querySelectorAll('.notification-toast-container .notification-list-item-message')].some(item => item.checkVisibility() && item.textContent === ${JSON.stringify(text)})`;
		await waitFor(`notification: ${text}`, async () => {
			const result = await this.request("Runtime.evaluate", { expression, returnByValue: true });
			return result?.result?.value === true;
		});
	}

	async activateNotificationAction(text: string, action: string): Promise<void> {
		const expression = `(() => {
			const message = [...document.querySelectorAll('.notification-toast-container .notification-list-item-message')].find(item =>
				item.checkVisibility() && item.textContent === ${JSON.stringify(text)});
			const button = [...(message?.closest('.notification-list-item')?.querySelectorAll('.monaco-button') ?? [])].find(item =>
				item.checkVisibility() && item.textContent.trim() === ${JSON.stringify(action)});
			if (!button) return false;
			button.focus();
			return document.activeElement === button;
		})()`;
		await waitFor(`keyboard focus on notification action “${action}” for ${text}`, async () => {
			const result = await this.request("Runtime.evaluate", { expression, returnByValue: true });
			return result?.result?.value === true;
		}, 7_000);
		await this.pressQuickInputKey("Enter");
	}

	pick(label: string): Promise<void> {
		return this.click(".quick-input-widget .quick-input-list .monaco-list-row .label-name", label);
	}

	async pickLaunchModel(selector: string): Promise<void> {
		const name = await waitFor(`launch model ${selector}`, async () => {
			const reply = await this.request("Runtime.evaluate", {
				expression: `(() => {
					const widget = [...document.querySelectorAll('.quick-input-widget')].find(widget =>
						widget.checkVisibility() && widget.querySelector('input')?.placeholder === 'Model');
					const row = [...(widget?.querySelectorAll('.quick-input-list .monaco-list-row') ?? [])].find(row =>
						row.querySelector('.label-description')?.textContent.trim().replace(/ · default$/, '') === ${JSON.stringify(selector)});
					return row?.querySelector('.label-name')?.textContent.trim();
				})()`, returnByValue: true,
			});
			return reply?.result?.value as string | undefined;
		}, 7_000);
		await this.pickByPlaceholder("Model", name);
	}

	async pickByPlaceholder(placeholder: string, label: string, acceptWithPointer = false): Promise<void> {
		// Raise the window before opening the picker, not here: focus changes can dismiss it.
		const picker = `(() => {
			const widget = [...document.querySelectorAll('.quick-input-widget')].find(widget =>
				widget.checkVisibility() && widget.querySelector('input')?.placeholder.endsWith(${JSON.stringify(placeholder)}));
			const input = widget?.querySelector('input');
			if (!input?.checkVisibility()) return false;
			if (document.activeElement !== input) input.focus();
			if (document.activeElement !== input) return false;
			input.setSelectionRange(input.value.startsWith('>') ? 1 : 0, input.value.length);
			return true;
		})()`;
		await waitFor(`focused quick input “${placeholder}”`, async () => {
			const result = await this.request("Runtime.evaluate", { expression: picker, returnByValue: true });
			return result?.result?.value === true;
		}, 7_000).catch(async (error: unknown) => {
			throw new Error(`${String(error)}; workbench: ${JSON.stringify(await this.nativeContext())}`, { cause: error });
		});
		await this.request("Input.insertText", { text: label });
		if (acceptWithPointer) {
			// Click the exact filtered option in this picker; the focused option may
			// be a different item in a picker with separators and item buttons.
			const widget = `.quick-input-widget:has(input[placeholder$=${JSON.stringify(placeholder)}])`;
			await this.click(`${widget} .quick-input-list .monaco-list-row .label-name`, label);
			return;
		}
		const selected = `(() => {
			const widget = [...document.querySelectorAll('.quick-input-widget')].find(widget =>
				widget.checkVisibility() && widget.querySelector('input')?.placeholder.endsWith(${JSON.stringify(placeholder)}));
			const rows = [...(widget?.querySelectorAll('.quick-input-list .monaco-list-row') ?? [])];
			const target = rows.findIndex(row => row.querySelector('.label-name')?.textContent.trim() === ${JSON.stringify(label)});
			const focused = rows.findIndex(row => row.classList.contains('focused'));
			// With an exact match but no focused row, ArrowDown starts keyboard navigation.
			if (target < 0) return;
			return Math.sign(target - focused);
		})()`;
		await waitFor(`focused quick input option “${label}”`, async () => {
			const result = await this.request("Runtime.evaluate", { expression: selected, returnByValue: true });
			const direction = result?.result?.value;
			if (direction === 0) return true;
			// VS Code can rank a recent fuzzy match above an exact command name.
			if (direction === 1) await this.pressQuickInputKey("ArrowDown");
			else if (direction === -1) await this.pressQuickInputKey("ArrowUp");
			return false;
		}, 7_000).catch(async (error: unknown) => {
			const result = await this.request("Runtime.evaluate", { expression: `JSON.stringify([...document.querySelectorAll('.quick-input-widget')].filter(widget => widget.checkVisibility()).map(widget => ({ value: widget.querySelector('input')?.value, items: widget.querySelector('.quick-input-list')?.innerText })))`, returnByValue: true });
			throw new Error(`${String(error)}; visible picker: ${result?.result?.value}`, { cause: error });
		});
		await this.pressQuickInputKey("Enter");
	}

	async quickInput(title: string, action: { text: string; accept?: false } | { key: "Enter" | "Escape"; focusedItem?: string }): Promise<void> {
		const focusedItem = "key" in action ? action.focusedItem : undefined;
		const expression = `(() => {
			const widget = [...document.querySelectorAll('.quick-input-widget')].find(widget => {
				const title = ${JSON.stringify(title)};
				return widget.checkVisibility() && (widget.querySelector('.quick-input-title')?.textContent.trim() === title ||
					widget.querySelector('.quick-input-message')?.textContent.trim().startsWith(title + ' ('));
			});
			if (!widget || (${focusedItem !== undefined} && widget.querySelector('.quick-input-list .monaco-list-row.focused .label-name')?.textContent.trim() !== ${JSON.stringify(focusedItem ?? "")})) return false;
			const input = widget.querySelector('input');
			if (!input?.checkVisibility()) return false;
			if (document.activeElement !== input) input.focus();
			return document.activeElement === input;
		})()`;
		await waitFor(`focused quick input “${title}”${focusedItem ? ` on “${focusedItem}”` : ""}`, async () => {
			const result = await this.request("Runtime.evaluate", { expression, returnByValue: true });
			return result?.result?.value === true;
		}, 7_000).catch(async (error: unknown) => {
			const result = await this.request("Runtime.evaluate", { expression: "[...document.querySelectorAll('.quick-input-widget, .notification-toast-container')].filter(e => e.checkVisibility()).map(e => e.innerText)", returnByValue: true });
			throw new Error(`${String(error)}; visible workbench prompts: ${JSON.stringify(result?.result?.value)}`, { cause: error });
		});
		if ("text" in action) await this.request("Input.insertText", { text: action.text });
		if ("text" in action && action.accept === false) return;
		await this.pressQuickInputKey("key" in action ? action.key : "Enter");
	}

	private async pressQuickInputKey(key: "Enter" | "Escape" | "ArrowUp" | "ArrowDown"): Promise<void> {
		const windowsVirtualKeyCode = { Enter: 13, Escape: 27, ArrowUp: 38, ArrowDown: 40 }[key];
		for (const type of ["rawKeyDown", "keyUp"]) {
			await this.request("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode });
		}
	}

	dismissNativeOverlay(): Promise<void> {
		return this.pressQuickInputKey("Escape");
	}

	confirm(label: string, ...details: string[]): Promise<void> {
		return this.click(".monaco-dialog-box .monaco-button", label, details);
	}

	async waitForTreeIcons(view: string, labels: string[], spinning: boolean): Promise<void> {
		const selector = `.customview-tree [role="tree"][aria-label=${JSON.stringify(view)}] [role="treeitem"]`;
		if (labels.length > 1) await this.expandNativeTreeRow(`${selector} .monaco-icon-name-container`, labels[0]);
		const expression = `(async () => {
			const rows = [...document.querySelectorAll(${JSON.stringify(selector)})];
			const icons = ${JSON.stringify(labels)}.map(label => rows.find(row =>
				row.querySelector('.monaco-icon-name-container')?.textContent.trim() === label
			)?.querySelector('.custom-view-tree-node-item-icon'));
			if (icons.some(icon => !icon?.checkVisibility())) return false;
			const animations = icon => icon.getAnimations({ subtree: true });
			if (!${spinning}) return icons.every(icon => animations(icon).length === 0);

			const transform = icon => getComputedStyle(icon).transform + ' ' + getComputedStyle(icon, '::before').transform;
			const running = icons.map(icon => animations(icon).find(animation => animation.playState === 'running'));
			if (running.some(animation => !animation)) return false;
			const before = icons.map(transform);
			const { promise, resolve } = Promise.withResolvers();
			setTimeout(resolve, 120);
			await promise;
			return icons.every((icon, index) => icon.checkVisibility()
				&& animations(icon).includes(running[index]) && transform(icon) !== before[index]);
		})()`;
		await waitFor(`${view} icons for ${labels.join(", ")} to ${spinning ? "rotate" : "be static"}`, async () => {
			const result = await this.request("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
			return result?.result?.value === true;
		}, 10_000).catch(async (error: unknown) => {
			const result = await this.request("Runtime.evaluate", {
				expression: `[...document.querySelectorAll(${JSON.stringify(selector)})].slice(0, 16).map(row => {
					const icon = row.querySelector('.custom-view-tree-node-item-icon');
					return { text: row.textContent, expanded: row.getAttribute('aria-expanded'), icon: icon?.className,
						visible: icon?.checkVisibility(), animations: icon?.getAnimations({ subtree: true }).map(a => a.playState) };
				})`, returnByValue: true,
			});
			throw new Error(`${String(error)}; rendered ${view} rows: ${JSON.stringify(result?.result?.value)}`, { cause: error });
		});
	}

	waitForSessionCost(estimate: number, nativeCost?: number): Promise<void> {
		const amount = `$${estimate.toFixed(2)}`;
		const pillText = `Cost: ${amount}`;
		const noticeText = nativeCost === undefined ? undefined : `$${nativeCost.toFixed(4)}`;
		return this.waitForChat(`${amount} in the footer and Context ${noticeText ? `with an explicit /cost notice of ${noticeText}` : "without a /cost notice"}`, `
			const pill = doc.querySelector('.footer .session-cost');
			if (!pill?.checkVisibility() || pill.textContent !== ${JSON.stringify(pillText)}) return false;
			const settings = [...doc.querySelectorAll('.footer .setting-label')];
			if (settings.map(label => label.textContent).join(' ') !== 'Model: Thinking: Mode:'
				|| !settings.every(label => label.checkVisibility()) || !pill.nextElementSibling?.textContent.startsWith('Last: ')) return false;
			const costs = [...doc.querySelectorAll('.transcript .notice.md tr')].filter(row => row.cells[0]?.textContent === 'Cost');
			const notice = ${JSON.stringify(noticeText ?? null)};
			if (notice === null ? costs.length !== 0 : costs.length !== 1 || costs[0].cells[1]?.textContent !== notice) return false;
			const context = doc.querySelector('.footer .context-pill');
			const details = doc.querySelector('#usage-details');
			if (!context?.checkVisibility() || !context.textContent.startsWith('Context: ') || !details) return false;
			if (details.hidden) context.click();
			if (!details.checkVisibility() || details.querySelector('[data-usage-section="cost"] dd')?.textContent !== ${JSON.stringify(amount)}) return false;
			details.querySelector('.usage-details-close').click();
			return true;
		`);
	}

	async showSessionStats(): Promise<void> {
		await this.waitForChat("Session actions button", `
			const summary = doc.querySelector('.session-menu > summary');
			if (!summary?.checkVisibility()) return false;
			if (!summary.parentElement.open) summary.click();
			return true;
		`);
		await this.waitForChat("Session stats (/cost) menu item", `
			const item = [...doc.querySelectorAll('.session-menu .kbd')].find(hint => hint.textContent === '/cost')?.parentElement;
			if (!item?.checkVisibility()) return false;
			item.click();
			return true;
		`);
	}

	async chooseChatSessionAction(label: string): Promise<void> {
		await this.waitForChat(`Session action “${label}”`, `
			const summary = doc.querySelector('.session-menu > summary');
			if (!summary?.checkVisibility()) return false;
			if (!summary.parentElement.open) {
				summary.click();
				return false;
			}
			const item = [...doc.querySelectorAll('.session-menu [role="menuitem"]')].find(item =>
				item.querySelector(':scope > span')?.textContent === ${JSON.stringify(label)});
			if (!item?.checkVisibility()) return false;
			item.click();
			return true;
		`);
	}

	waitForWorkingTranscriptTail(...expectedLabels: [string, ...string[]]): Promise<void> {
		return this.waitForChat(`visible stack (${expectedLabels.join("; ")}) below the live tool at the Pilot transcript tail and elapsed time only in the footer`, `
			const transcript = doc.querySelector('.transcript[aria-label="Conversation"]');
			if (!transcript?.checkVisibility()) return false;
			const tool = transcript.querySelector('.tool[data-tool-call-id][data-status="running"]');
			const activity = transcript.lastElementChild;
			if (!tool || !activity?.matches('.transcript-activity') || !activity.checkVisibility()) return false;
			const { top, bottom } = activity.getBoundingClientRect();
			const card = tool.getBoundingClientRect();
			const labels = ${JSON.stringify(expectedLabels)};
			const spinners = [...activity.querySelectorAll('.pilot-spinner')];
			if (spinners.length !== labels.length || activity.textContent.includes('·')) return false;
			const activityFontSize = parseFloat(getComputedStyle(transcript).fontSize);
			let previousBottom = top;
			for (const [index, spinner] of spinners.entries()) {
				const glyph = spinner.querySelector('.pilot-spinner-frame');
				const label = glyph?.nextElementSibling;
				if (!glyph?.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || !glyph.textContent.trim()
					|| !label?.checkVisibility() || label.textContent !== labels[index]) return false;
				const glyphBox = glyph.getBoundingClientRect();
				if (glyphBox.width <= 0 || glyphBox.height <= 0 || glyphBox.right > label.getBoundingClientRect().left) return false;
				if (Math.abs(glyphBox.left - card.left) >= 1) return false;
				if (Math.abs(parseFloat(getComputedStyle(label).fontSize) / activityFontSize - 1.15) >= 0.01) return false;
				const bounds = spinner.getBoundingClientRect();
				if (bounds.top < previousBottom - 1) return false;
				previousBottom = bounds.bottom;
			}
			const viewport = transcript.getBoundingClientRect();
			const elapsed = doc.querySelector('.footer .elapsed');
			return top >= viewport.top && bottom <= viewport.bottom + 1 && card.bottom <= top
				&& doc.querySelectorAll('.transcript-activity').length === 1
				&& !transcript.querySelector('.elapsed')
				&& elapsed?.checkVisibility() && /^[0-9]+s$/.test(elapsed.textContent)
				&& !doc.querySelector('.footer .pilot-spinner')
				&& !labels.some(label => doc.querySelector('.footer').textContent.includes(label));
		`);
	}

	waitForCompactionProgress(): Promise<void> {
		return this.waitForChat("visible orange dashed Context compaction divider above the progress card", `
			const rule = doc.querySelector('.transcript > .compaction-active > .divider-context');
			${dividerChecks("Context compaction", "dashed", "--vscode-charts-orange")}
			const card = rule.nextElementSibling;
			return card?.checkVisibility() && card.textContent.includes('Compacting...')
				&& rule.getBoundingClientRect().bottom <= card.getBoundingClientRect().top;
		`);
	}

	waitForCompactionSummary(): Promise<void> {
		return this.waitForChat("visible orange dashed Context compacted divider above the retained disclosure, without a footer success pill", `
			const transcript = doc.querySelector('.transcript');
			const rules = transcript?.querySelectorAll('.divider-context');
			if (rules?.length !== 1 || transcript.querySelector('.compaction-active')) return false;
			if (doc.querySelector('.footer')?.textContent.includes('Context compacted')) return false;
			const [rule] = rules;
			${dividerChecks("Context compacted", "dashed", "--vscode-charts-orange")}
			const card = rule.nextElementSibling;
			const summary = card?.querySelector(':scope > summary');
			return card?.matches('details.note') && !card.open && summary?.checkVisibility()
				&& summary.textContent === 'Context compacted' && card.querySelector('.md')?.textContent.includes('Fake summary of');
		`);
	}

	waitForTranscriptReady(shown: boolean): Promise<void> {
		return this.waitForChat(shown ? "visible green solid Ready divider at the transcript tail" : "idle transcript without a Ready divider", `
			// A turn that settles before init is restored as history, not as a live Ready divider.
			if (!doc.defaultView.performance.getEntriesByName('omp-pilot:webview:init').length) return false;
			const transcript = doc.querySelector('.transcript');
			if (!transcript?.checkVisibility() || !doc.querySelector('.footer [data-activity="ready"]')?.checkVisibility()) return false;
			const rules = transcript.querySelectorAll(':scope > .divider-ready');
			if (!${shown}) return rules.length === 0;
			if (rules.length !== 1) return false;
			const [rule] = rules;
			${dividerChecks("Ready", "solid", "--vscode-testing-iconPassed")}
			return rule === transcript.lastElementChild;
		`);
	}

	async sendComposerMessage(text: string): Promise<void> {
		const chat = await waitFor("active composer", () => this.findChat(`
			const input = doc.querySelector('vscode-textarea.input');
			return input?.checkVisibility() && input.shadowRoot?.querySelector('textarea')?.disabled === false
				&& !!doc.querySelector('.footer [data-activity="ready"]')?.checkVisibility();
		`));
		try {
			const entered = await chat.evaluate(`
				const input = doc.querySelector('vscode-textarea.input');
				const textarea = input?.shadowRoot?.querySelector('textarea');
				if (!textarea || textarea.disabled) return false;
				textarea.focus();
				textarea.value = ${JSON.stringify(text)};
				textarea.dispatchEvent(new doc.defaultView.Event('input', { bubbles: true, composed: true }));
				return input.value === ${JSON.stringify(text)};
			`);
			if (entered !== true) throw new Error("Composer did not accept the live draft");
			await waitFor("enabled Send button", () => chat.evaluate(`
				const send = doc.querySelector('vscode-button[aria-label="Send message"]');
				return !!send?.checkVisibility() && !send.disabled;
			`), 5_000);
			await chat.evaluate(`doc.querySelector('vscode-button[aria-label="Send message"]').click(); return true;`);
		} finally {
			await chat.detach?.();
		}
	}

	async submitWithReadyDivider(text: string): Promise<void> {
		const chat = await waitFor("Ready divider and active composer", () => this.findChat(`
			return !!doc.querySelector('.transcript > .divider-ready')?.checkVisibility()
				&& !!doc.querySelector('vscode-textarea.input')?.checkVisibility();
		`));
		try {
			const result = await chat.evaluate(`
				const textarea = doc.querySelector('vscode-textarea.input')?.shadowRoot?.querySelector('textarea');
				if (!textarea || textarea.disabled) return 'Composer is unavailable';
				textarea.value = ${JSON.stringify(text)};
				textarea.dispatchEvent(new doc.defaultView.Event('input', { bubbles: true, composed: true }));
				if (!doc.querySelector('.transcript > .divider-ready')) return 'Ready disappeared before submission';
				textarea.dispatchEvent(new doc.defaultView.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, composed: true, cancelable: true }));
				return doc.querySelector('.transcript > .divider-ready') ? 'Ready survived composer submission' : true;
			`);
			if (result !== true) throw new Error(String(result));
		} finally {
			await chat.detach?.();
		}
	}

	waitForRootActivity(phase: "working" | "awaiting-background" | "ready"): Promise<void> {
		return this.waitForChat(`root activity: ${phase}`, `
			const phase = ${JSON.stringify(phase)};
			const active = doc.querySelector('.transcript-activity');
			const elapsed = doc.querySelector('.footer .elapsed');
			const wait = doc.querySelector('.footer [data-activity="awaiting-background"]');
			const ready = doc.querySelector('.footer [data-activity="ready"]');
			if (phase === 'working') return active?.checkVisibility() && active.textContent.includes('Working...') && elapsed?.checkVisibility() && !wait && !ready;
			if (active || elapsed) return false;
			if (phase === 'ready') return ready?.checkVisibility() && !wait;
			const glyph = wait?.querySelector('.pilot-spinner-frame');
			return glyph?.checkVisibility() && glyph.getAnimations({ subtree: true }).some(animation => animation.playState === 'running')
				&& wait.querySelector('.pilot-spinner > :last-child')?.textContent === 'Awaiting background work' && !ready
				&& !doc.querySelector('.transcript > .divider-ready');
		`);
	}

	waitForAsyncSubagentCards(phase: "pending" | "running" | "settled"): Promise<void> {
		return this.waitForChat(`async subagent cards: ${phase}`, `
			const phase = ${JSON.stringify(phase)};
			const fallback = doc.querySelector('.transcript > .subagent[data-agent-id="DesktopAsyncFallback"]');
			const strip = doc.querySelector('details.active-tasks');
			const names = [...strip?.querySelectorAll('.active-task-name') ?? []].map(row => row.textContent);
			if (phase === 'pending') return fallback?.dataset.status === 'pending' && !names.includes('DesktopAsyncFallback');
			const detached = doc.querySelector('.transcript > .subagent[data-agent-id="DesktopAsyncDetached"]');
			const prompt = doc.querySelector('.transcript > .sa-entry[data-agent-id="DesktopAsyncDetached"] .msg.user .bubble');
			if (!prompt?.checkVisibility() || !prompt.textContent.includes('Inspect the desktop assignment')) return false;
			// The redundant details row can unmount; the retained assignment pill shows completion.
			if (phase === 'settled') return fallback?.dataset.status === 'completed' &&
				prompt.querySelector('.task-name-pill.task-completed')?.checkVisibility() && !detached?.checkVisibility() &&
				!names.includes('DesktopAsyncFallback') && !names.includes('DesktopAsyncDetached');
			return strip?.checkVisibility() && names.includes('DesktopAsyncFallback') && names.includes('DesktopAsyncDetached') &&
				detached?.checkVisibility() && detached.dataset.status === 'running' && !detached.open &&
				detached.querySelector('.sa-desc')?.textContent === 'Task details' && detached.querySelector('.sa-task')?.hidden === true &&
				detached.querySelector('.tool-duration')?.textContent === '9s';
		`);
	}

	waitForDesktopTaskAssignment(id: string, assignment: string, layout: "fallback" | "prompt"): Promise<void> {
		return this.waitForTranscriptRows(`task ${id} shows its assignment in the ${layout}`, `
			let launch = false;
			let fallback = false;
			let prompt = false;
			if (!(yield* scan(row => {
				if (row.dataset.agentId !== ${JSON.stringify(id)}) return;
				if (row.matches('.subagent')) {
					launch = true;
					fallback = !row.open && row.querySelector('.sa-desc')?.textContent === ${JSON.stringify(assignment)};
				}
				if (row.matches('.sa-entry[data-task-assignment-prompt]')) {
					const bubble = row.querySelector('.msg.user .bubble');
					prompt = bubble?.checkVisibility() && bubble.innerText.includes(${JSON.stringify(assignment)});
				}
			}))) return false;
			return ${layout === "fallback"} ? fallback : !launch && prompt;
		`);
	}

	async waitForInlineDesktopTask(id: string, status: "running" | "inactive" | "completed", siblingDescription?: string): Promise<void> {
		await this.waitForDesktopActiveTasks(id, status === "running", siblingDescription);
		await this.waitForTranscriptRows(`inline ${status} task rows for ${id}${siblingDescription ? ` with ${siblingDescription}` : ""}`, `
			const id = ${JSON.stringify(id)};
			const status = ${JSON.stringify(status)};
			const order = [];
			const colors = new Map();
			const pills = {};
			const results = [];
			let launchBox, launchState, toolBox, toolFrame;
			let providerSummary;
			let outputFailure = 'missing result row';
			let themedColor = getComputedStyle(transcript).color;
			const recordPill = (kind, pill, layoutFailure) => {
				const visible = !!pill?.checkVisibility();
				const text = pill?.textContent ?? null;
				const color = visible ? getComputedStyle(pill).color : null;
				pills[kind] = { visible, text, color, layoutFailure };
				if (!layoutFailure && visible && text === 'Task: ' + id) colors.set(kind, color);
			};
			const frameStyle = element => {
				const { borderTopStyle, borderTopWidth, borderTopColor, borderRadius, backgroundColor } = getComputedStyle(element);
				return { borderTopStyle, borderTopWidth, borderTopColor, borderRadius, backgroundColor };
			};
			if (!(yield* scan(row => {
				if (row.matches('.notice') && row.textContent.includes('Root event between task rows')) order.push('notice');
				if (row.dataset.agentId !== id) return;
				const launch = row.matches('.subagent');
				if (launch) launchState = { status: row.dataset.status, open: row.open, durationVisible: row.querySelector('.tool-duration')?.checkVisibility() ?? 'missing' };
				if (launch && launchState.status === status && !launchState.open && launchState.durationVisible === false) {
					if (status === 'completed') themedColor = getComputedStyle(row.querySelector('summary .card-icon')).color;
					launchBox = row.getBoundingClientRect();
					recordPill('launch', row.querySelector('summary .task-name-pill'));
				}
				if (!row.matches('.sa-entry')) return;
				const pillCount = row.querySelectorAll('.task-name-pill').length;
				const bubble = row.querySelector('.msg.user .bubble');
				if (bubble?.textContent.includes('Check task row placement')) recordPill('prompt', bubble.querySelector('.task-name-pill'), pillCount !== 1 ? { pillCount } : undefined);
				if (row.textContent.includes('First desktop worker update')) {
					order.push('message');
					recordPill('message', row.querySelector('.task-name-pill'));
				}
				if (row.dataset.entryId === 'message:assistant:thinking-only') {
					const heading = row.querySelector('.thinking > summary');
					const pill = heading?.querySelector('.task-name-pill');
					const label = heading?.querySelector('.thinking-label')?.getBoundingClientRect();
					const badge = pill?.getBoundingClientRect();
					const open = heading?.parentElement.open;
					const placed = pillCount === 1 && !open && label && badge && badge.left >= label.right && badge.top < label.bottom && badge.bottom > label.top;
					recordPill('thinking', pill, placed ? undefined : { pillCount, open, label, badge });
				}
				if (row.dataset.entryId === 'message:assistant:provider-thinking') {
					const heading = row.querySelector('div.thinking-summary > div.thinking-summary-heading');
					const prefix = heading?.querySelector('.thinking-summary-prefix');
					const headline = heading?.querySelector('.thinking-summary-headline');
					const pill = heading?.querySelector('.task-name-pill');
					providerSummary = heading?.checkVisibility() && headline?.checkVisibility() && pill?.checkVisibility()
						&& prefix?.textContent === 'Thinking · ' && headline.textContent === 'Checking the output.'
						&& pillCount === 1 && pill.textContent === 'Task: ' + id
						&& heading.title === 'Reported duration: 0' && heading.tabIndex === 0
						&& !row.querySelector('details, summary, .card-icon');
				}
				const advisor = row.querySelector('.advisor-card > summary');
				if (advisor) recordPill('advisor', advisor.querySelector('.task-name-pill'));
				const card = row.querySelector('.tool-bash');
				if (card) {
					order.push('tool');
					toolBox = card.getBoundingClientRect();
					toolFrame = frameStyle(card);
					recordPill('tool', card.querySelector(':scope > summary .task-name-pill'), card.open || pillCount !== 1 ? { open: card.open, pillCount } : undefined);
				}
				if (status !== 'completed') return;
				const resultLabel = row.querySelector(':scope > .sa-entry-label');
				const isFinalOutput = resultLabel?.lastChild?.textContent === 'Final output';
				if (!isFinalOutput && !row.innerText.includes('desktop task result')) return;
				results.push(frameStyle(row));
				outputFailure = 'result label is missing or hidden, or the model-facing wrapper is present';
				if (!resultLabel?.checkVisibility() || !isFinalOutput || row.innerText.includes('"permissive"')) return;
				const fields = row.querySelector(':scope > .sa-entry-content > dl.task-output-fields');
				outputFailure = 'structured fields are missing or hidden';
				if (!fields?.checkVisibility()) return;
				const frameBox = row.getBoundingClientRect();
				const labelBox = resultLabel.getBoundingClientRect();
				const outputBox = fields.getBoundingClientRect();
				outputFailure = 'structured fields are not below the label and inside the result frame';
				if (labelBox.top <= frameBox.top || labelBox.bottom >= outputBox.top || outputBox.bottom >= frameBox.bottom
					|| outputBox.left <= frameBox.left || outputBox.right >= frameBox.right) return;
				const terms = [...fields.querySelectorAll(':scope > dt')];
				const answer = terms.find(term => term.textContent === 'answer');
				const answerValue = answer?.nextElementSibling;
				const notes = terms.find(term => term.textContent === 'notes');
				const notesValue = notes?.nextElementSibling;
				const note = notesValue?.querySelector(':scope > ol > li:only-child');
				outputFailure = 'wrong or hidden answer/notes fields: ' + fields.innerText;
				if (!answer?.checkVisibility() || !answerValue?.matches('dd') || !answerValue.checkVisibility() || answerValue.innerText !== '42'
					|| !notes?.checkVisibility() || !notesValue?.matches('dd') || !note?.checkVisibility() || note.innerText !== 'desktop task result') return;
				outputFailure = undefined;
				recordPill('result', resultLabel.querySelector('.task-name-pill'));
			}))) return false;
			const failures = {};
			if (order.join(',') !== 'message,notice,tool') failures.order = order;
			if (!launchBox) failures.launch = launchState ?? 'missing';
			if (!toolBox) failures.tool = 'missing';
			if (!providerSummary) failures.providerSummary = 'missing prefixed static task summary with its inline badge and zero-duration hint';
			if (launchBox && toolBox && (Math.abs(launchBox.left - toolBox.left) >= 1 || Math.abs(launchBox.right - toolBox.right) >= 1)) {
				failures.cardAlignment = { launch: [launchBox.left, launchBox.right], tool: [toolBox.left, toolBox.right] };
			}
			const expectedPills = ['launch', 'prompt', 'message', 'thinking', 'advisor', 'tool'];
			if (status === 'completed') {
				expectedPills.push('result');
				if (results.length !== 1 || outputFailure) failures.structuredOutput = { count: results.length, outputFailure };
				const [resultFrame] = results;
				if (toolFrame && resultFrame && (resultFrame.borderTopStyle !== 'solid' || resultFrame.borderTopWidth !== toolFrame.borderTopWidth
					|| resultFrame.borderRadius !== toolFrame.borderRadius || resultFrame.backgroundColor !== toolFrame.backgroundColor
					|| resultFrame.borderTopColor === resultFrame.backgroundColor || resultFrame.borderTopColor === 'rgba(0, 0, 0, 0)')) {
					failures.resultFrame = { result: resultFrame, tool: toolFrame };
				}
			}
			for (const kind of expectedPills) {
				if (colors.get(kind) !== themedColor) (failures.pills ??= { expectedColor: themedColor })[kind] = pills[kind] ?? 'missing';
			}
			return Object.keys(failures).length === 0 || failures;
		`);
	}

	private waitForDesktopActiveTasks(id: string, running: boolean, siblingDescription?: string): Promise<void> {
		const expectedRows = Number(running) + Number(siblingDescription !== undefined);
		return this.waitForChat(`${expectedRows} running tasks in the strip`, `
			const id = ${JSON.stringify(id)};
			const strip = doc.querySelector('.active-tasks');
			if (${expectedRows} === 0) return !strip?.checkVisibility();
			if (!strip?.checkVisibility() || strip.open) return false;
			const summary = strip.querySelector(':scope > summary');
			const preview = summary?.querySelector('.active-task-preview');
			const count = summary?.querySelector('.active-task-count');
			const siblingName = 'DesktopSibling';
			if (!preview?.checkVisibility() || preview.textContent !== (${running} ? id : siblingName)
				|| !count?.checkVisibility() || count.textContent !== ${JSON.stringify(`${expectedRows} running`)}) return false;
			summary.click();
			if (!strip.open) return false;
			const tasks = [...strip.querySelectorAll('li')];
			const hasTask = (name, brief, activity) => tasks.some(task => {
				const title = task.querySelector('.active-task-name');
				const description = task.querySelector('.active-task-brief');
				const detail = task.querySelector('.active-task-activity');
				const timers = task.querySelector('.active-task-timers');
				const age = timers?.querySelector('.active-task-last-activity');
				const total = timers?.querySelector('.active-task-elapsed');
				return task.checkVisibility() && title?.checkVisibility() && title.textContent === name
					&& description?.checkVisibility() && description.textContent === brief
					&& timers?.checkVisibility() && timers.getBoundingClientRect().left >= title.getBoundingClientRect().right
					&& !!total?.textContent && total.textContent !== '—' && !!age?.textContent && (!activity || age.textContent !== '—')
					&& (!activity || (detail?.checkVisibility() && detail.textContent === activity));
			});
			const sibling = ${JSON.stringify(siblingDescription ?? null)};
			const matches = !preview.checkVisibility() && !summary.querySelector('.active-task-timers') && tasks.length === ${expectedRows}
				&& (!${running} || hasTask(id, 'Check desktop task rows', 'Checking the output.'))
				&& (!sibling || hasTask(siblingName, sibling));
			summary.click();
			return matches;
		`);
	}

	checkAdvisorCards(id: string): Promise<void> {
		return this.waitForTranscriptRows("separate root and task Advisor cards with readable content", `
			let root = false;
			let task = false;
			if (!(yield* scan(row => {
				const card = row.matches('.advisor-card') ? row : row.querySelector('.advisor-card');
				if (!card?.checkVisibility() || card.open) return;
				const summary = card.querySelector(':scope > summary');
				const badge = summary.querySelector('.task-name-pill');
				if (row === card) {
					if (card.querySelector('.task-name-pill')) return;
					summary.click();
					root = card.open && card.innerText.includes('Review the status label')
						&& card.innerText.includes('1 turn ago') && !card.innerText.includes('Model-facing wrapper');
				} else {
					if (row.dataset.agentId !== ${JSON.stringify(id)} || !badge?.checkVisibility()
						|| badge.textContent !== 'Task: ' + ${JSON.stringify(id)} || row.querySelectorAll('.task-name-pill').length !== 1) return;
					summary.click();
					task = card.open && card.innerText.includes('Compare <status> with src/status.ts') && !card.querySelector('a, .maybe-path');
				}
				if (card.open) summary.click();
			}))) return false;
			return root && task;
		`);
	}

	checkBackgroundOutputCard(): Promise<void> {
		return this.waitForTranscriptRows("compact bg_17 output notice and expandable literal match", `
			let matches = false;
			if (!(yield* scan(card => {
				if (!card.matches('.async-notify-card')) return;
				const summary = card.querySelector(':scope > summary');
				if (!summary?.checkVisibility() || !summary.innerText.includes('Background job output') ||
					!summary.innerText.includes('bg_17') || !summary.innerText.includes('Running')) return;
				if (!card.open && card.innerText.includes('<ready>')) return;
				if (!card.open) summary.click();
				matches = card.open && card.querySelector('.async-notify-report pre')?.checkVisibility() &&
					card.innerText.includes('Matched /ready/') && card.innerText.includes('<ready>') &&
					!card.innerText.includes('Long model-facing command');
			}))) return false;
			return matches;
		`);
	}

	async checkFollowThroughRowGrowth(): Promise<void> {
		await this.waitForChat("an earlier row grows while Follow output is enabled", `
			const transcript = doc.querySelector('.transcript');
			const follow = doc.querySelector('button[aria-label="Follow output"][aria-pressed="true"]');
			if (!transcript || !follow || transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop > 1) return false;
			const viewport = transcript.getBoundingClientRect();
			const rows = [...transcript.querySelectorAll(':scope > [data-row-key]:not(.transcript-pinned)')].filter(row => {
				const box = row.getBoundingClientRect();
				return row.checkVisibility() && box.bottom > viewport.top && box.top < viewport.bottom;
			});
			const row = rows.find(row => row.matches('.msg.assistant')) ?? rows.at(-2) ?? rows.at(-1);
			if (!row) return false;
			row.dataset.testFollowHeight = row.style.minHeight;
			row.style.minHeight = (transcript.scrollHeight + 500) + 'px';
			return transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop > 1;
		`);
		await this.waitForChat("row growth restores the tail without a scroll input", `
			const transcript = doc.querySelector('.transcript');
			const row = transcript?.querySelector('[data-test-follow-height]');
			const follow = doc.querySelector('button[aria-label="Follow output"][aria-pressed="true"]');
			if (!row || !follow || transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop > 1) return false;
			row.style.minHeight = row.dataset.testFollowHeight;
			delete row.dataset.testFollowHeight;
			return true;
		`);
	}

	waitForRetainedThinkingSummaries(): Promise<void> {
		return this.waitForTranscriptRows("retained provider headlines preserve punctuation and disclose only subsequent lines", `
			const expected = [['Checking the live tool……', 'Comparing its status…'], ['Reading tool output.']];
			const cards = [];
			if (!(yield* scan(row => {
				if (!row.matches('.msg.assistant:not(.sa-entry)')) return;
				for (const card of row.querySelectorAll('.thinking-summary')) {
					const labels = expected[cards.length];
					const heading = card.querySelector(':scope > .thinking-summary-heading');
					const lines = [...card.querySelectorAll('.thinking-summary-line')];
					let valid = labels && heading?.checkVisibility() && heading.textContent === 'Thinking · ' + labels[0]
						&& !card.querySelector('.card-icon, .md, .task-name-pill, button, a, [role=button], [tabindex], [aria-expanded]')
						&& lines.length === labels.length - 1;
					if (valid && lines.length) {
						valid = card.matches('details') && !card.open && heading.matches('summary')
							&& card.querySelectorAll('summary').length === 1 && lines.every(line => !line.checkVisibility());
						if (valid) {
							heading.click();
							valid = card.open && lines.every((line, index) => line.checkVisibility() && line.textContent === labels[index + 1]);
							heading.click();
						}
					} else if (valid) {
						valid = card.matches('div') && heading.matches('div') && !card.querySelector('summary, details');
					}
					cards.push(valid);
				}
			}))) return false;
			return cards.length === expected.length && cards.every(Boolean);
		`);
	}

	waitForRestoredAssistant(text: string, agentId?: string): Promise<void> {
		return this.waitForTranscriptRows(`restored assistant response: ${text}`, `
			let found = false;
			const traversed = yield* scan(row => {
				if (row.matches('.msg.assistant') && row.dataset.agentId === ${JSON.stringify(agentId)}
					&& row.textContent.includes(${JSON.stringify(text)})) found = true;
			});
			return traversed && found;
		`);
	}

	waitForEmptyChatBanner(): Promise<void> {
		return this.waitForChat("loaded SVG banner in the ready, empty chat", `
			const banner = doc.querySelector('.transcript .empty img.empty-banner');
			return !!doc.querySelector('.footer [data-activity="ready"]')?.checkVisibility()
				&& !!banner?.checkVisibility({ visibilityProperty: true, opacityProperty: true })
				&& banner.offsetWidth > 0 && banner.offsetHeight > 0
				&& new URL(banner.src).pathname.endsWith('/docs/images/pilot-banner.svg')
				&& banner.alt === 'Put OMP in the pilot seat!'
				&& banner.complete && banner.naturalWidth === 1160 && banner.naturalHeight === 240;
		`);
	}

	waitForFirstPromptWithoutBanner(prompt: string): Promise<void> {
		return this.waitForChat("first prompt is visible and the empty chat banner is hidden", `
			const banner = doc.querySelector('.transcript img.empty-banner');
			return !banner?.checkVisibility({ visibilityProperty: true, opacityProperty: true })
				&& [...doc.querySelectorAll('.transcript .msg.user .bubble')].some(bubble =>
					bubble.checkVisibility() && bubble.textContent.includes(${JSON.stringify(prompt)}));
		`);
	}

	waitForQuietToolRegistration(): Promise<void> {
		return this.waitForChat("welcome without a tool registration notice", `
			return doc.querySelector('.empty')?.checkVisibility() && !doc.querySelector('.notice[data-source="toolCommands"]');
		`);
	}

	async expandToolRegistration(): Promise<void> {
		await this.waitForChat("collapsed mixed tool registration disclosure", `
			const summary = doc.querySelector('.notice[data-source="toolCommands"] summary');
			if (!summary?.checkVisibility() || summary.textContent.trim() !== '2 tools added' || summary.parentElement.open) return false;
			summary.click();
			return true;
		`);
		await this.waitForChat("one tool registration notice with readable mixed tool names", `
			const notices = doc.querySelectorAll('.notice[data-source="toolCommands"]');
			if (notices.length !== 1 || !notices[0].checkVisibility()) return false;
			const tools = notices[0].querySelectorAll('.tool-command-changes li');
			return Array.from(tools, tool => tool.textContent).join(', ') === 'Find references, Example status';
		`);
	}

	async waitForQuestions(step = 0, count = 0, current?: { id: string; prompt?: string }): Promise<void> {
		const label = `Questions (${count})`;
		try { await this.waitForChat(count ? `${label}, ${current ? `showing ${current.prompt ?? current.id}` : "collapsed"}` : "Questions hidden with no active dialogs", `
			const bars = [...doc.querySelectorAll('.questions')];
			const [questions] = bars;
			const panel = doc.getElementById('questions-panel');
			const dialogs = [...doc.querySelectorAll('.dialog[data-request-id]')];
			if (doc.querySelector('.transcript .dialog')) return false;
			if (!${count}) return !bars.some(bar => bar.checkVisibility()) && !dialogs.length;
			if (bars.length !== 1 || !panel || !questions.contains(panel) || dialogs.some(dialog => !panel.contains(dialog))) return false;
			const toggle = questions?.querySelector('vscode-button.question-toggle');
			const current = ${JSON.stringify(current ?? null)};
			if (!toggle?.checkVisibility() || toggle.textContent.trim() !== ${JSON.stringify(label)}
				|| toggle.getAttribute('aria-expanded') !== String(!!current)
				|| toggle.getAttribute('aria-controls') !== panel.id) return false;
			const position = questions.querySelector('.question-position');
			const previous = questions.querySelector('[aria-label="Previous question"]');
			const next = questions.querySelector('[aria-label="Next question"]');
			if (${count} > 1 ? !position?.checkVisibility() || position.textContent.trim() !== ${JSON.stringify(`${step} of ${count}`)}
				|| !previous?.checkVisibility() || previous.disabled !== (${step} === 1)
				|| !next?.checkVisibility() || next.disabled !== (${step} === ${count})
				: position?.checkVisibility() || previous?.checkVisibility() || next?.checkVisibility()) return false;
			const visible = dialogs.filter(dialog => dialog.checkVisibility());
			if (!current) return visible.length === 0 && !panel.checkVisibility();
			if (!panel.checkVisibility() || visible.length !== 1 || visible[0].dataset.requestId !== current.id) return false;
			return !current.prompt || [...visible[0].querySelectorAll('.question .dtitle, h2, legend, label')].some(heading =>
				heading.checkVisibility() && heading.textContent.trim() === current.prompt);
		`);
		} catch (error) {
			const chat = await this.findChat("return true;");
			try {
				const observed = await chat?.evaluate(`
					const bar = doc.querySelector('.questions');
					return { count: bar?.querySelector('.question-toggle')?.textContent, expanded: bar?.querySelector('.question-toggle')?.getAttribute('aria-expanded'),
						position: bar?.querySelector('.question-position')?.textContent,
						steps: [...(bar?.querySelectorAll('.dialog') ?? [])].map(step => ({ id: step.dataset.requestId, tool: step.dataset.toolCallId, hidden: step.hidden })) };
				`);
				throw new Error(`${String(error)}; observed ${JSON.stringify(observed)}`, { cause: error });
			} finally { await chat?.detach?.(); }
		}
	}

	waitForQuestionSummary(cardSelector: string, prompts: readonly string[], choices: readonly string[]): Promise<void> {
		return this.waitForTranscriptRows(`read-only transcript summary (${cardSelector}) for ${prompts.join(", ")}`, `
			const selector = ${JSON.stringify(cardSelector)};
			const expectedChoices = ${JSON.stringify(choices)};
			let found = false;
			const scanned = yield* scan(row => {
				if (found) return;
				const cards = row.matches(selector) ? [row] : row.querySelectorAll(selector);
				for (const card of cards) {
					const summary = card.querySelector('.question-summary');
					if (!summary?.checkVisibility() || summary.querySelector('form, input, select, textarea, button, vscode-button, vscode-radio, vscode-checkbox, vscode-textfield, vscode-textarea, [role=button]')) continue;
					const labels = [...summary.querySelectorAll('.question-summary-prompt, .question-summary-heading')].filter(el => el.checkVisibility()).map(el => el.textContent.trim());
					const choices = [...summary.querySelectorAll('.question-summary-choices > li')].filter(el => el.checkVisibility()).map(el => el.textContent.trim());
					if (${JSON.stringify(prompts)}.every(prompt => labels.some(label => label === prompt || label.startsWith(prompt + ' ')))
						&& choices.length === expectedChoices.length && choices.every((choice, index) => choice === expectedChoices[index])) {
						found = true;
						break;
					}
				}
			});
			return scanned && found;
		`);
	}

	async collapseQuestionWithEscape(id: string): Promise<void> {
		await this.waitForChat("focus the current question's answer field", `
			const dialog = [...doc.querySelectorAll('#questions-panel .dialog[data-request-id]')].find(dialog =>
				dialog.dataset.requestId === ${JSON.stringify(id)} && dialog.checkVisibility());
			const input = dialog?.querySelector('vscode-textfield');
			if (!input?.checkVisibility() || input.disabled) return false;
			input.focus();
			return doc.activeElement === input;
		`);
		await this.pressQuickInputKey("Escape");
	}

	clickQuestionsControl(label: string): Promise<void> {
		return this.waitForChat(`Questions navigator control “${label}”`, `
			const control = [...doc.querySelectorAll('.questions vscode-button')].find(button =>
				(button.getAttribute('aria-label') || button.textContent.trim()) === ${JSON.stringify(label)});
			if (!control?.checkVisibility() || control.disabled) return false;
			control.click();
			return true;
		`);
	}

	waitForQuestionsBelowTodos(): Promise<void> {
		return this.waitForChat("Questions below full-plan progress and above the composer, with a separate reminder attempt", `
			const questions = doc.querySelector('.questions');
			const todos = doc.querySelector('.todos');
			const composer = doc.querySelector('.composer');
			return questions?.checkVisibility() && todos?.checkVisibility() && composer?.checkVisibility()
				&& todos.querySelector('.todo-summary')?.textContent === 'Todos 1/2'
				&& [...doc.querySelectorAll('.footer .runtime-status')].some(status => status.textContent === 'Reminders: 1/5' && status.checkVisibility()
					&& status.title === 'Todo reminders, how many times a reminder has been sent')
				&& todos.getBoundingClientRect().bottom <= questions.getBoundingClientRect().top
				&& questions.getBoundingClientRect().bottom <= composer.getBoundingClientRect().top;
		`);
	}

	waitForFormContext(id: string): Promise<void> {
		return this.waitForChat("visible rollout form context without embedded markup", `
			const dialog = doc.querySelector('#questions-panel .dialog[data-request-id="' + CSS.escape(${JSON.stringify(id)}) + '"]');
			if (!dialog?.checkVisibility() || dialog.querySelector('img')) return false;
			const visibleText = [...dialog.querySelectorAll('h2, p, legend, .dwaiting')]
				.filter(el => el.checkVisibility()).map(el => el.textContent.trim());
			return ['Preview rollout', 'Preview deploys expire automatically. Choose where it should run and which checks to include.',
				'Target environment', 'Release checks', 'Awaiting answer'].every(text => visibleText.includes(text));
		`);
	}

	clickDialogControl(id: string, label: string): Promise<void> {
		return this.waitForChat(`visible dialog control “${label}”`, `
			const dialog = [...doc.querySelectorAll('#questions-panel .dialog[data-request-id]')].find(dialog =>
				dialog.dataset.requestId === ${JSON.stringify(id)} && dialog.checkVisibility());
			const control = [...(dialog?.querySelectorAll('vscode-button, label, vscode-radio, vscode-checkbox') ?? [])].find(el =>
				(el.querySelector('.olabel')?.firstChild?.textContent ?? el.textContent).trim() === ${JSON.stringify(label)}
				&& el.checkVisibility() && !el.disabled && !el.matches(':disabled'));
			if (!control) return false;
			control.click();
			return true;
		`);
	}

	waitForFormOutcomes(...statuses: ("resolved" | "cancelled")[]): Promise<void> {
		return this.waitForTranscriptRows(`form history: ${statuses.join(", ")}, in the secondary lane with no active dialog or retained form data`, `
			if (doc.querySelector('#questions-panel .dialog') || doc.querySelector('.questions')?.checkVisibility()) return false;
			const expected = ${JSON.stringify(statuses)};
			const history = [];
			const style = view.getComputedStyle(transcript);
			const narrow = view.matchMedia('(max-width: 640px)').matches;
			const scanned = yield* scan(row => {
				if (!row.matches('.pilot-question') || row.querySelector('.record-label')?.textContent !== 'Extension question: Form from omp') return;
				const bounds = transcript.getBoundingClientRect();
				const start = bounds.left + parseFloat(style.paddingLeft);
				const end = bounds.left + transcript.clientWidth - parseFloat(style.paddingRight);
				const card = row.getBoundingClientRect();
				history.push({ status: row.dataset.status,
					inSecondaryLane: Math.abs(card.right - end) < 1 && (narrow ? Math.abs(card.left - start) < 1 : card.left > start + 1),
					redacted: !/Preview rollout|pilot-preview/.test(row.querySelector('.record-content').textContent) && !row.innerText.includes('pilot-preview'),
				});
			});
			if (!scanned) return { history };
			return history.length === expected.length && history.every((row, i) =>
				row.inSecondaryLane && row.status === expected[i] && row.redacted) || { history };
		`);
	}

	async checkOutboundToolText(toolCallId: string, selector: string, text: string[], options: { markdown?: boolean; noFileActions?: boolean; status?: string } = {}): Promise<void> {
		await this.waitForChat(`visible outbound tool text for ${toolCallId}`, `
			const card = [...doc.querySelectorAll('details[data-tool-call-id]')].find(node => node.dataset.toolCallId === ${JSON.stringify(toolCallId)});
			const summary = card?.querySelector(':scope > summary');
			if (!summary?.checkVisibility()) return false;
			if (!card.open) summary.click();
			const content = [...card.querySelectorAll(${JSON.stringify(selector)})].filter(node => node.checkVisibility());
			const expected = ${JSON.stringify(text)};
			return content.length === expected.length && content.every((node, i) => node.textContent.trimEnd() === expected[i]
				&& (${options.markdown === true} ? !!node.querySelector('strong') : !node.querySelector('a, strong, em')))
				&& (!${options.noFileActions === true} || !card.querySelector('a, .file-block'))
				&& (!${JSON.stringify(options.status ?? "")} || card.innerText.includes(${JSON.stringify(options.status ?? "")}));
		`);
	}

	waitForAcceptedSteering(recipient: string, body: string): Promise<void> {
		return this.waitForChat(`accepted steering to ${recipient}`, `
			const records = [...doc.querySelectorAll('.pilot-subagent-steering')];
			if (records.length !== 1) return false;
			const [record] = records;
			const summary = record.querySelector('summary');
			if (!summary?.checkVisibility() || !summary.textContent.includes(${JSON.stringify(recipient)})
				|| !summary.textContent.includes('Accepted by OMP')) return false;
			if (!record.open) summary.click();
			const content = record.querySelector('.record-content');
			return content?.checkVisibility() && content.textContent === ${JSON.stringify(body)} && !content.querySelector('a, strong');
		`);
	}

	/** Measure live terminal delivery, then inspect retained rows in transcript reading order. */
	async observeLiveSubtasks(waves: readonly (readonly string[])[], emit: () => Promise<void>): Promise<LiveSubtaskObservation> {
		const chat = await waitFor("visible chat for live subtask probe", () => this.findChat(`
			const view = doc.defaultView;
			const transcript = doc.querySelector('.transcript');
			const follow = doc.querySelector('button[aria-label="Follow output"]');
			if (!view || doc.hidden || !transcript?.checkVisibility() || !transcript.clientHeight || !follow) return false;
			const phases = ${JSON.stringify(waves)}.map(ids => ({ ids, ingress: [], applied: [], peakBacklog: 0, gaps: [], drained: false }));
			const byId = new Map(phases.flatMap(phase => phase.ids.map(id => [id, phase])));
			const active = new Set();
			const completed = [], assistant = [], outputs = [], finishedTools = [];
			let raf, scanFrame, restoreReader, lastFrame, scanResult;
			let scanStage = 'waiting for live batches', liveViewport, headViewport, lastViewport;
			let viewports = 0;
			const seen = new Set();
			let liveTail = null;
			let peakMountedRows = 0;
			let hidden = doc.hidden;
			let resets = 0;
			const trackVisibility = () => { hidden ||= doc.hidden; };
			const onFrame = timestamp => {
				for (const phase of active) {
					if (lastFrame !== undefined) phase.gaps.push(timestamp - lastFrame);
					// Keep the frame after the final applied batch, not the idle time spent polling or scanning.
					if (phase.drained) active.delete(phase);
					else phase.drained = phase.applied.length >= phase.ids.length;
				}
				lastFrame = timestamp;
				raf = view.requestAnimationFrame(onFrame);
			};
			const onMessage = ({ data }) => {
				if (data?.type === 'init' || data?.type === 'reset') resets++;
				const events = data?.type === 'events' ? data.events : data?.type === 'event' ? [data.ev] : [];
				for (const event of events) {
					if (event?.type !== 'subagent_lifecycle') continue;
					const { id, status } = event.payload;
					const phase = byId.get(id);
					if (!phase) continue;
					if (status === 'started') active.add(phase);
					if (status !== 'completed') continue;
					phase.ingress.push(id);
					phase.peakBacklog = Math.max(phase.peakBacklog, phase.ingress.length - phase.applied.length);
				}
			};
			// This desktop-only hook runs after every event in the batch is processed. Never hold the ACK.
			view.__pilotHoldEventAck = (_receipt, events) => {
				for (const event of events) {
					if (event?.type === 'subagent_lifecycle' && event.payload.status === 'completed') {
						byId.get(event.payload.id)?.applied.push(event.payload.id);
					}
				}
				return false;
			};
			const rowSelector = ':scope > [data-row-key]';
			const recordMounts = () => {
				peakMountedRows = Math.max(peakMountedRows, transcript.querySelectorAll(rowSelector).length);
			};
			const observer = new view.MutationObserver(recordMounts);
			observer.observe(transcript, { childList: true });
			recordMounts();
			view.addEventListener('message', onMessage, { capture: true, passive: true });
			doc.addEventListener('visibilitychange', trackVisibility);
			raf = view.requestAnimationFrame(onFrame);

			function viewport() {
				const top = transcript.scrollTop;
				const width = transcript.clientWidth;
				const height = transcript.clientHeight;
				const limit = transcript.scrollHeight - height;
				const viewportTop = transcript.getBoundingClientRect().top + transcript.clientTop;
				const mounted = transcript.querySelectorAll(rowSelector);
				const rows = [...mounted].filter(row => {
					if (row.classList.contains('transcript-pinned') || !row.checkVisibility()) return false;
					const box = row.getBoundingClientRect();
					return box.height > 0 && box.bottom > viewportTop && box.top < viewportTop + height;
				});
				return { top, width, height, limit, rows, mounted: mounted.length, following: follow.getAttribute('aria-pressed') === 'true' };
			}
			function describe({ top, width, height, limit, rows, mounted, following }) {
				return top + '/' + limit + ' ' + width + 'x' + height + ' follow=' + following
					+ ' rows=' + rows.length + '/' + mounted + ' [' + (rows[0]?.dataset.rowKey ?? '-')
					+ '..' + (rows.at(-1)?.dataset.rowKey ?? '-') + ']';
			}
			function describeLayout() {
				const describeElement = element => {
					const style = view.getComputedStyle(element);
					const { top, bottom } = element.getBoundingClientRect();
					return [element.dataset.rowKey ?? element.className, style.display, style.position, style.contentVisibility,
						style.contain, element.getClientRects().length, top, bottom].join(':');
				};
				const rows = transcript.querySelectorAll(rowSelector);
				const gaps = [...transcript.querySelectorAll(':scope > .transcript-gap')];
				const ancestors = [];
				for (let node = transcript; node; node = node.parentElement) ancestors.push(describeElement(node));
				if (view.frameElement) ancestors.push(describeElement(view.frameElement));
				return 'layout=' + ancestors.join(' > ') + '; pinned=' + transcript.querySelectorAll(rowSelector + '.transcript-pinned').length
					+ '; rows=' + [rows[0], rows[rows.length - 1]].filter(Boolean).map(describeElement).join(',')
					+ '; gaps=' + gaps.map(gap => gap.style.height + '/' + gap.offsetHeight).join(',');
			}
			const scanEvidence = () => scanStage + '; ' + viewports + ' viewports, ' + seen.size + ' fixture rows, ' + resets + ' resets'
				+ '; live=' + (liveViewport ?? '-') + '; head=' + (headViewport ?? '-') + '; last=' + (lastViewport ?? '-');
			function afterPaint(stage, accept) {
				scanStage = stage;
				let previousPaint;
				function sample() {
					try {
						const current = viewport();
						lastViewport = describe(current);
						if (resets) throw new Error('live transcript was replaced');
						// Scrolling mounts rows on rAF; measuring and painting them can move the window again.
						if (!doc.hidden && current.width && current.height && previousPaint === lastViewport && accept(current)) return;
						previousPaint = lastViewport;
						scanFrame = view.requestAnimationFrame(sample);
					} catch (error) {
						scanResult = String(error) + '; ' + scanEvidence();
					}
				}
				scanFrame = view.requestAnimationFrame(sample);
			}
			function startScan() {
				view.cancelAnimationFrame(raf);
				const latest = phases.at(-1).ids.at(-1);
				afterPaint('waiting for live tail', current => {
					const tail = current.rows.findLast(row => byId.has(row.dataset.agentId) && row.matches('.task-output-card'));
					// A batch receipt is not a paint fence. Prove this is the populated, followed transcript before leaving it.
					if (!current.following || current.limit - current.top > 1 || tail?.dataset.agentId !== latest) return false;
					const tailKey = tail.dataset.rowKey;
					liveTail = { id: latest, text: tail.querySelector('.sa-entry-content').textContent.trim() };
					liveViewport = lastViewport;
					restoreReader = () => { if (follow.getAttribute('aria-pressed') !== 'true') follow.click(); };
					let previous;
					function scan(current) {
						const { top, height, limit, rows } = current;
						const keys = new Set(rows.map(row => row.dataset.rowKey));
						if (!previous) headViewport = lastViewport;
						if (current.following || !keys.size || (!previous ? top > 1 : top <= previous.top || !rows.some(row => previous.keys.has(row.dataset.rowKey)))) {
							throw new Error('transcript scan lost viewport continuity; previous=' + (previous?.description ?? '-'));
						}
						viewports++;
						for (const row of rows) {
							const id = row.dataset.agentId;
							if (!byId.has(id) || seen.has(row.dataset.rowKey)) continue;
							seen.add(row.dataset.rowKey);
							if (row.matches('.subagent')) completed.push({ id, status: row.dataset.status });
							if (row.matches('.sa-entry.msg.assistant')) {
								assistant.push({ id, headings: [...row.querySelectorAll('[data-kind="text"] h3')].map(heading => heading.textContent) });
							}
							if (row.matches('.task-output-card')) outputs.push({ id, text: row.querySelector('.sa-entry-content').textContent.trim() });
							if (row.querySelector('.tool-bash[data-status="done"]')) finishedTools.push(id);
						}
						if (limit - top <= 1) {
							if (!keys.has(tailKey)) throw new Error('transcript scan reached the scroll limit without the live tail row');
							scanStage = 'reached live tail';
							scanResult = true;
							return true;
						}
						previous = { top, keys, description: lastViewport };
						transcript.scrollTop = top + Math.max(1, Math.floor(height * 0.75));
						// Capture the new reader anchor before a queued refresh can restore the old one.
						transcript.dispatchEvent(new view.Event('scroll'));
						afterPaint('scanning next viewport', scan);
						return true;
					}
					transcript.dispatchEvent(new view.KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
					afterPaint('scanning head', scan);
					return true;
				});
			}

			view.__pilotLiveSubtaskProbe = {
				checkpoint() {
					if (scanStage === 'waiting for live batches' && active.size === 0 && phases.every(phase => phase.drained)) startScan();
					return scanResult;
				},
				read() {
					return { completed, assistant, outputs, finishedTools, liveTail, peakMountedRows, resets, hidden,
						scan: scanEvidence() + (scanResult === true ? '' : '; ' + describeLayout()),
						runningTasks: !!doc.querySelector('.active-tasks')?.checkVisibility(),
						phases: phases.map(phase => {
							const gaps = phase.gaps.slice().sort((a, b) => a - b);
							return { ingress: phase.ingress, applied: phase.applied, backlog: phase.ingress.length - phase.applied.length,
								peakBacklog: phase.peakBacklog, frameSamples: gaps.length, maxFrameGapMs: gaps.at(-1) ?? 0,
								p95FrameGapMs: gaps[Math.ceil(gaps.length * 0.95) - 1] ?? 0 };
						}),
					};
				},
				dispose() {
					observer.disconnect();
					view.cancelAnimationFrame(raf);
					if (scanFrame !== undefined) view.cancelAnimationFrame(scanFrame);
					view.removeEventListener('message', onMessage, true);
					doc.removeEventListener('visibilitychange', trackVisibility);
					delete view.__pilotHoldEventAck;
					delete view.__pilotLiveSubtaskProbe;
					restoreReader?.();
				},
			};
			return true;
		`));
		const read = () => chat.evaluate("return doc.defaultView.__pilotLiveSubtaskProbe?.read();") as Promise<LiveSubtaskObservation>;
		try {
			await emit();
			const scan = await waitFor("live subtask batches to drain and retained rows to be scanned", () =>
				chat.evaluate("return doc.defaultView.__pilotLiveSubtaskProbe?.checkpoint();"), 20_000).catch(async (error: unknown) => {
				const partial = await read().catch(() => undefined);
				const phases = partial?.phases.map(({ ingress, applied }) => `${ingress.length}/${applied.length}`).join(", ");
				throw new Error(`${String(error)}; ingress/applied: ${phases ?? "unavailable"}; scan: ${partial?.scan ?? "unavailable"}`, { cause: error });
			});
			if (scan !== true) throw new Error(String(scan));
			return await read();
		} finally {
			try {
				await chat.evaluate("doc.defaultView.__pilotLiveSubtaskProbe?.dispose(); return true;");
			} finally {
				await chat.detach?.();
			}
		}
	}

	private async waitForTranscriptRows(what: string, body: string): Promise<void> {
		const visibleTranscript = `
			const transcript = doc.querySelector('.transcript');
			const follow = doc.querySelector('button[aria-label="Follow output"]');
			if (doc.hidden || !transcript?.checkVisibility() || !transcript.clientHeight || !follow) return false;
		`;
		let chat: ChatFrame | undefined;
		let lastCheck: unknown;
		let lastPaint: unknown;
		try {
			await waitFor(what, async () => {
				chat ??= await this.findChat(`${visibleTranscript} return true;`);
				if (!chat) return false;
				const observation = await chat.evaluate(`
					${visibleTranscript}
					const view = doc.defaultView;
					// Advance at most one viewport per CDP request; a throttled paint must not block Runtime.evaluate.
					const probe = view.__pilotTranscriptRowScan ??= (function* () {
						const wasFollowing = follow.ariaPressed === 'true';
						const priorTop = transcript.scrollTop;
						let scanFailure;
						function move(top) {
							transcript.scrollTop = top;
							// Capture the new reader anchor before a queued live refresh can restore the old one.
							transcript.dispatchEvent(new view.Event('scroll'));
						}
						function* paint(phase) {
							let painted = false;
							let frame = view.requestAnimationFrame(() => {
								frame = view.requestAnimationFrame(() => { painted = true; });
							});
							try {
								do { yield { phase, top: transcript.scrollTop, width: transcript.clientWidth, height: transcript.clientHeight }; } while (!painted);
							} finally {
								if (!painted) view.cancelAnimationFrame(frame);
							}
						}
						// Visit rows in reading order through overlapping viewports; don't retain detached nodes.
						function* scan(visit) {
							const seen = new Set();
							// Home pauses Follow and mounts the head even if only the tail is mounted now.
							transcript.dispatchEvent(new view.KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
							let previousTop = -1;
							for (;;) {
								yield* paint(previousTop < 0 ? 'head' : 'next viewport');
								const top = transcript.scrollTop;
								const height = transcript.clientHeight;
								const limit = transcript.scrollHeight - height;
								if (previousTop < 0 ? top > 1 : top <= previousTop && limit - top > 1) {
									scanFailure = { top, previousTop, height, limit, seen: [...seen] };
									return false;
								}
								const viewportTop = transcript.getBoundingClientRect().top + transcript.clientTop;
								for (const row of transcript.querySelectorAll(':scope > [data-row-key]:not(.transcript-pinned)')) {
									if (seen.has(row.dataset.rowKey) || !row.checkVisibility()) continue;
									const box = row.getBoundingClientRect();
									if (box.bottom <= viewportTop || box.top >= viewportTop + height) continue;
									seen.add(row.dataset.rowKey);
									visit(row);
								}
								if (limit - top <= 1) return true;
								previousTop = top;
								move(top + Math.max(1, Math.floor(height / 2)));
							}
						}
						function* check() {
							${body}
						}
						let matches;
						try {
							matches = yield* check();
						} finally {
							if (wasFollowing && follow.ariaPressed !== 'true') follow.click();
							else if (!wasFollowing) move(priorTop);
						}
						yield* paint('restore');
						return matches === true ? true : { predicates: matches, scanFailure };
					})();
					const result = probe.next();
					if (!result.done) return { paint: result.value };
					delete view.__pilotTranscriptRowScan;
					return { check: result.value };
				`) as { paint?: unknown; check?: unknown } | false;
				if (observation && "check" in observation) lastCheck = observation.check;
				else lastPaint = observation && observation.paint;
				return observation !== false && observation.check === true;
			}, 10_000);
		} catch (error) {
			throw new Error(`${String(error)}; transcript check=${JSON.stringify(lastCheck)}; last paint=${JSON.stringify(lastPaint)}`, { cause: error });
		} finally {
			if (chat) {
				try {
					await chat.evaluate(`
						const view = doc.defaultView;
						view.__pilotTranscriptRowScan?.return();
						delete view.__pilotTranscriptRowScan;
					`);
				} finally {
					await chat.detach?.();
				}
			}
		}
	}

	async waitForWebview(what: string, body: string, matchTitle = false): Promise<void> {
		try { await this.waitForChat(what, body, matchTitle); }
		catch (error) {
			const chat = await this.findChat("return true;", matchTitle);
			try {
				const observed = await chat?.evaluate(`return { title: doc.title, header: doc.querySelector('.header')?.innerText,
					banner: doc.querySelector('.banner')?.innerText, composerDisabled: doc.querySelector('.input')?.disabled, focused: doc.hasFocus(),
					viewport: [doc.documentElement.clientWidth, doc.documentElement.clientHeight] };`);
				throw new Error(`${String(error)}; visible webview: ${JSON.stringify(observed)}`, { cause: error });
			} finally { await chat?.detach?.(); }
		}
	}

	async activateWebviewLink(selector: string, label: string): Promise<void> {
		await this.waitForWebview(`focus webview link “${label}”`, `
			const link = [...doc.querySelectorAll(${JSON.stringify(selector)})].find(el => el.textContent === ${JSON.stringify(label)});
			if (!link?.checkVisibility()) return false;
			link.focus();
			return doc.activeElement === link && doc.hasFocus();
		`);
		const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 };
		await this.request("Input.dispatchKeyEvent", { ...enter, type: "keyDown", text: "\r", unmodifiedText: "\r" });
		await this.request("Input.dispatchKeyEvent", { ...enter, type: "keyUp" });
	}

	async activateChatControl(selector: string, label: string): Promise<void> {
		const geometry = `
			const control = [...doc.querySelectorAll(${JSON.stringify(selector)})].find(el =>
				el.textContent === ${JSON.stringify(label)} || el.getAttribute('aria-label') === ${JSON.stringify(label)});
			if (!control?.checkVisibility() || control.matches(':disabled')) return false;
			control.scrollIntoView({ block: 'nearest', inline: 'nearest' });
			const rect = control.getBoundingClientRect();
			const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
			if (!control.contains(doc.elementFromPoint(x, y))) return false;
			const origin = frame.getBoundingClientRect();
			return { x: origin.left + x, y: origin.top + y };
		`;
		const point = await waitFor(`visible webview control “${label}”`, async () => {
			const chat = await this.findChat(`return !!(() => { ${geometry} })();`);
			if (!chat) return;
			try {
				const local = await chat.evaluate(geometry) as { x: number; y: number } | false;
				if (!local) return;
				// Mouse events sent to the workbench need the outer webview's content origin.
				const owner = await this.request("DOM.getFrameOwner", { frameId: chat.frameId });
				const box = await this.request("DOM.getBoxModel", { backendNodeId: owner?.backendNodeId });
				const quad = box?.model?.content;
				if (quad) return { x: quad[0]! + local.x, y: quad[1]! + local.y };
			} finally { await chat.detach?.(); }
		}, 10_000);
		await this.request("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", buttons: 1, clickCount: 1 });
		await this.request("Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button: "left", buttons: 0, clickCount: 1 });
	}

	private async waitForChat(what: string, body: string, matchTitle = true): Promise<void> {
		await waitFor(what, async () => {
			const chat = await this.findChat(body, matchTitle);
			if (!chat) return false;
			await chat.detach?.();
			return true;
		}, 10_000);
	}

	private async findChat(body: string, matchTitle = true): Promise<ChatFrame | undefined> {
		const evaluate = async (body: string, sessionId?: string, contextId?: number): Promise<unknown> => {
			const expression = `(async () => {
				const frame = document.querySelector('#active-frame');
				const doc = frame?.contentDocument;
				if (!frame?.checkVisibility() || !doc || doc.hidden) return false;
				if (${matchTitle && typeof this.chatTarget === "string"} && doc.querySelector('.header > .title')?.textContent !== ${JSON.stringify(this.chatTarget)}) return false;
				if (${matchTitle && typeof this.chatTarget === "object"} && doc.querySelector('.header > .title')?.getAttribute('title') !== ${JSON.stringify(typeof this.chatTarget === "object" ? this.chatTarget.cwd : undefined)}) return false;
				${body}
			})()`;
			const result = await this.request("Runtime.evaluate", { expression, contextId, awaitPromise: true, returnByValue: true }, sessionId);
			return result?.result?.value;
		};
		// The outer VS Code webview frame is cross-origin to the workbench. Evaluate there;
		// its same-origin active frame contains the extension's rendered DOM.
		// A retained, hidden view can still report visible content in its own document.
		const [targets, visible] = await Promise.all([
			this.request("Target.getTargets", {}),
			this.request("Runtime.evaluate", { expression: `Array.from(document.querySelectorAll('iframe.webview')).filter(frame =>
				frame.checkVisibility({ visibilityProperty: true }) && frame.getBoundingClientRect().width && frame.getBoundingClientRect().height).map(frame => frame.name)`, returnByValue: true }),
		]);
		const { targetInfos = [] } = targets ?? {};
		const visibleNames = new Set(visible?.result?.value as string[]);
		const visibleWebview = (url: string) => url.startsWith("vscode-webview://") && visibleNames.has(new URL(url).searchParams.get("id") ?? "");
		for (const target of targetInfos) {
			if (target.type !== "iframe" || !visibleWebview(target.url)) continue;
			const { sessionId } = await this.request("Target.attachToTarget", { targetId: target.targetId, flatten: true }) ?? {};
			if (!sessionId) continue;
			const inTarget = (body: string) => evaluate(body, sessionId);
			const detach = async () => { await this.request("Target.detachFromTarget", { sessionId }); };
			let found = false;
			try {
				found = await inTarget(body) === true;
				if (found) return { frameId: target.targetId, evaluate: inTarget, detach };
			} finally {
				if (!found) await detach();
			}
		}
		const { frameTree } = await this.request("Page.getFrameTree", {}) ?? {};
		for (const { frame } of frameTree?.childFrames ?? []) {
			if (!visibleWebview(frame.url) || targetInfos.some(target => target.targetId === frame.id)) continue;
			const { executionContextId } = await this.request("Page.createIsolatedWorld", { frameId: frame.id, worldName: "pilot-desktop-test" }) ?? {};
			if (executionContextId === undefined) continue;
			const inFrame = (body: string) => evaluate(body, undefined, executionContextId);
			if (await inFrame(body) === true) return { frameId: frame.id, evaluate: inFrame };
		}
	}

	close(): void {
		this.ws.close();
	}
}
