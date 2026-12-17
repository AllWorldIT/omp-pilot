// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import * as assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { marked } from "marked";
import * as vscode from "vscode";
import { type MenuObservation, type MenuSource, type MenuTrace, observeNativeMenu } from "./native-menu";
import { waitFor } from "./util";
import { primaryWorkbenchSocket } from "./workbench-target";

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

class RequestTimeoutError extends Error {}

export interface SessionPrompts {
	dialogs: { message: string; buttons: string[] }[];
	pickers: { title: string; prompt: string; placeholder: string; choices: string[] }[];
}

const promptSocketTimeout = 1_000;

interface ChatFrame {
	frameId: string;
	webviewName: string;
	evaluate(body: string): Promise<unknown>;
	detach?(): Promise<void>;
}

interface PointerPoint { x: number; y: number }

interface InterceptedDragData {
	items: { mimeType: string; data: string }[];
	dragOperationsMask: number;
}

interface ChatPointer {
	point: PointerPoint;
	viewport: [number, number];
}

const describeElement = `(el) => el && ({ tag: el.localName, id: el.id, class: el.getAttribute('class'),
	name: el.getAttribute('name'), label: el.getAttribute('aria-label') })`;
const visibleDialogs = `[...document.querySelectorAll('.monaco-dialog-box')].filter(el => el.checkVisibility()).map(el => el.innerText)`;
const sessionPromptSnapshot = `(() => {
	const visible = el => el?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
	const shown = (root, selector, limit) => {
		const elements = [];
		for (const el of root.querySelectorAll(selector)) {
			if (!visible(el)) continue;
			elements.push(el);
			if (elements.length === limit) break;
		}
		return elements;
	};
	const clip = text => text?.trim().slice(0, 200) ?? '';
	const label = el => clip(el.innerText) || clip(el.getAttribute('aria-label'));
	const field = (root, selector) => {
		const el = root.querySelector(selector);
		return visible(el) ? label(el) : '';
	};
	return {
		dialogs: shown(document, '.monaco-dialog-box', 4).map(dialog => ({
			message: clip(shown(dialog, '.dialog-message-text, .dialog-message-detail', 2).map(label).join(' ')),
			buttons: shown(dialog, '.dialog-buttons .monaco-button', 8).map(label),
		})),
		pickers: shown(document, '.quick-input-widget', 4).map(picker => {
			const input = picker.querySelector('input[placeholder]');
			return {
				title: field(picker, '.quick-input-title'),
				prompt: field(picker, '.quick-input-message'),
				placeholder: visible(input) ? clip(input.getAttribute('placeholder')) : '',
				choices: shown(picker, '.quick-input-list .monaco-list-row', 8).map(row => field(row, '.label-name')),
			};
		}),
	};
})()`;
const nativeOverlay = `(() => {
	let active = document.activeElement;
	while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
	const selector = '.monaco-dialog-box, .quick-input-widget, .monaco-menu [role="menu"]';
	const visible = el => el.checkVisibility() && !el.closest('[inert]');
	const focused = active?.closest(selector);
	const overlay = focused && visible(focused) ? focused : [...document.querySelectorAll(selector)].find(visible);
	return overlay && { kind: overlay.getAttribute('role') ?? overlay.className, picker: overlay.matches('.quick-input-widget'),
		focused: overlay === focused && document.hasFocus() };
})()`;

const menuKeys = { Home: 36, End: 35, ArrowDown: 40, ArrowUp: 38, Enter: 13 };

// Batch-root JSONL is retained on failure. No input values, document contents or message bodies.
function recordNativeEvent(event: object): void {
	const result = process.env.OMP_E2E_RESULT;
	if (result) appendFileSync(join(dirname(result), "native-menu.jsonl"), JSON.stringify({ at: Date.now(), ...event }) + "\n");
}

const iframeContentBox = `(iframe) => {
	const rect = iframe.getBoundingClientRect();
	const css = getComputedStyle(iframe);
	const left = parseFloat(css.borderLeftWidth) + parseFloat(css.paddingLeft);
	const top = parseFloat(css.borderTopWidth) + parseFloat(css.paddingTop);
	const right = parseFloat(css.borderRightWidth) + parseFloat(css.paddingRight);
	const bottom = parseFloat(css.borderBottomWidth) + parseFloat(css.paddingBottom);
	return { x: rect.left + left, y: rect.top + top, width: rect.width - left - right, height: rect.height - top - bottom };
}`;

const chatControlHit = `(control) => {
	if (!control) return { matches: false, issue: 'control missing' };
	const nativeInput = control.matches('vscode-textarea');
	const field = nativeInput ? control.shadowRoot?.querySelector('textarea') : control;
	if (!field) return { matches: false, issue: 'native textarea missing' };
	if (!field.checkVisibility() || field.matches(':disabled') || control.matches(':disabled')) {
		return { matches: false, issue: 'target is hidden or disabled' };
	}
	const rect = field.getBoundingClientRect();
	const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
	const docHit = doc.elementFromPoint(x, y);
	const shadowHit = nativeInput ? control.shadowRoot.elementFromPoint(x, y) : null;
	const box = (${iframeContentBox})(frame);
	const point = { x: box.x + x, y: box.y + y };
	const frameHit = document.elementFromPoint(point.x, point.y);
	const matches = rect.width > 0 && rect.height > 0 && frameHit === frame &&
		(nativeInput ? docHit === control && shadowHit === field : control.contains(docHit));
	const hover = doc.defaultView.__pilotClickProbe?.hover;
	return { matches, hovered: hover?.includes(field) ?? false, nativeInput, pointer: { point, viewport: [innerWidth, innerHeight] },
		localPoint: { x, y }, fieldRect: rect.toJSON(), docHit: describe(docHit), shadowHit: describe(shadowHit),
		activeFrameHit: describe(frameHit) };
}`;

const workbenchWebviewHit = `(iframe, pointer) => {
	const box = (${iframeContentBox})(iframe);
	const point = pointer ? { x: box.x + pointer.point.x, y: box.y + pointer.point.y } :
		{ x: box.x + box.width / 2, y: box.y + box.height / 2 };
	const visible = iframe.checkVisibility({ visibilityProperty: true }) && box.width > 0 && box.height > 0;
	const hit = document.elementFromPoint(point.x, point.y);
	const viewportMatches = !!pointer && Math.abs(box.width - pointer.viewport[0]) <= 1 &&
		Math.abs(box.height - pointer.viewport[1]) <= 1;
	return { point, visible, box, viewportMatches, workbenchHasFocus: document.hasFocus(), active: describe(document.activeElement),
		hit: describe(hit), hitIntendedIframe: hit === iframe, matches: visible && viewportMatches && hit === iframe };
}`;

const startClickProbe = `
	const view = doc.defaultView;
	view.__pilotClickProbe?.stop();
	const controller = new view.AbortController();
	view.__pilotClickTimeline = undefined;
	const probe = { events: [], hover: null, dispatchPoint: null, stop: () => {
		controller.abort();
		view.__pilotClickTimeline = { events: probe.events, dispatchPoint: probe.dispatchPoint };
		delete view.__pilotClickProbe;
	} };
	view.__pilotClickProbe = probe;
	for (const type of ['pointerover', 'pointermove', 'pointerdown', 'pointerup', 'click', 'focus', 'blur']) {
		view.addEventListener(type, event => {
			if (!event.isTrusted) return;
			const path = event.composedPath();
			if (type === 'pointermove' || type === 'pointerover') probe.hover = path;
			if (probe.events.length === 24) probe.events.shift();
			probe.events.push({ type, at: event.timeStamp, point: 'clientX' in event ? [event.clientX, event.clientY] : undefined,
				target: path[0] === view ? 'window' : describe(path[0]), documentHasFocus: doc.hasFocus(),
				active: describe(doc.activeElement), shadowActive: describe(doc.activeElement?.shadowRoot?.activeElement) });
		}, { capture: true, passive: true, signal: controller.signal });
	}
`;


const stopClickProbe = `
	const view = doc?.defaultView;
	view?.__pilotClickProbe?.stop();
	const pointerTimeline = view?.__pilotClickTimeline;
	if (view) delete view.__pilotClickTimeline;
`;

interface DragObservation {
	selection: string;
	events: { type: string; trusted: boolean; onField: boolean; canceled: boolean; target: string; text?: string }[];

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
	private menuSource?: MenuSource;
	private caseStarted = false;

	private constructor(private readonly ws: WebSocket, private chatTarget?: string | { cwd: string }) {}

	static async connect(chatTarget?: string | { cwd: string }): Promise<Workbench> {
		const workbench = new Workbench(await Workbench.openSocket(), chatTarget);
		try {
			await workbench.bringToFront();
			return workbench;
		} catch (error) {
			workbench.close();
			throw error;
		}
	}

	/** Inspect a failed test without bringing a window forward or targeting a particular chat. */
	static async forDiagnostics(): Promise<Workbench> {
		return new Workbench(await Workbench.openSocket(promptSocketTimeout));
	}

	async sessionPrompts(): Promise<SessionPrompts> {
		const prompts = await this.evaluateNative<SessionPrompts | undefined>(sessionPromptSnapshot);
		if (!prompts) throw new Error("The workbench did not return a session prompt snapshot");
		return prompts;
	}

	private static async openSocket(timeoutMs?: number): Promise<WebSocket> {
		const ws = new WebSocket(await primaryWorkbenchSocket());
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const listeners = new AbortController();
		const options = { once: true, signal: listeners.signal };
		ws.addEventListener("open", () => resolve(), options);
		ws.addEventListener("error", () => reject(new Error("Could not connect to the isolated workbench")), options);
		const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
			reject(new RequestTimeoutError("Timed out opening the diagnostic workbench connection"));
		}, timeoutMs);
		try {
			await promise;
			return ws;
		} catch (error) {
			ws.close();
			throw error;
		} finally {
			clearTimeout(timer);
			listeners.abort();
		}
	}

	/** Keep the case's CDP connection and overlay ownership when a new chat's title can change. */
	targetChatByDirectory(cwd: string): void {
		this.chatTarget = { cwd };
	}

	async bringToFront(): Promise<void> {
		await this.request("Page.bringToFront", {});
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
			reject(new RequestTimeoutError(`Timed out: ${method}`));
		}, 3000);
		this.ws.addEventListener("message", receive);
		try {
			this.ws.send(JSON.stringify({ id, method, params, sessionId }));
		} catch (error) {
			cleanup();
			reject(error);
		}
		return promise;
	}

	private async evaluateNative<T>(expression: string): Promise<T> {
		const result = await this.request("Runtime.evaluate", { expression, returnByValue: true });
		return result?.result?.value as T;
	}

	async beginNativeCase(): Promise<void> {
		const overlay = await this.evaluateNative(nativeOverlay);
		if (overlay) throw new Error(`Previous case left native UI open: ${JSON.stringify(overlay)}`);
		this.caseStarted = true;
	}

	async finishNativeCase(failed: boolean): Promise<void> {
		if (!this.caseStarted) return;
		this.caseStarted = false;
		await this.stopMenu(failed ? "case failed" : "inspection");
		const overlay = await this.evaluateNative<{ kind: string; focused: boolean; picker: boolean } | undefined>(nativeOverlay);
		if (failed) recordNativeEvent({ outcome: "case failed", overlay, ...await this.evaluateNative<object>(`({
			windowFocused: document.hasFocus(), focus: document.activeElement?.localName,
			picker: !!document.querySelector('.quick-input-widget')?.checkVisibility(),
			dialog: !!document.querySelector('.monaco-dialog-box')?.checkVisibility(),
		})`) });
		if (!overlay) return;
		if (failed && overlay.picker && !overlay.focused) {
			// ignoreFocusOut inputs can survive a window switch. Cancel only the fixture's quick input,
			// never send Escape to whatever took focus.
			await vscode.commands.executeCommand("workbench.action.closeQuickOpen");
		} else {
			if (!overlay.focused) throw new Error(`Cannot dismiss unfocused ${overlay.kind}`);
			await this.dismissNativeOverlay();
		}
		await waitFor(`fixture ${overlay.kind} to close`, async () => !(await this.evaluateNative(nativeOverlay)), 7_000);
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
		return `[...document.querySelectorAll(${JSON.stringify(selector)})]`;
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

	async waitForNativeListSettled(selector: string, relatedTree?: string): Promise<void> {
		const result = await this.request("Runtime.evaluate", {
			expression: `(() => {
				const list = document.querySelector(${JSON.stringify(selector)});
				if (!list?.checkVisibility()) return false;
				const { promise, resolve } = Promise.withResolvers();
				const complete = ready => { observer.disconnect(); clearTimeout(quiet); clearTimeout(deadline); resolve(ready); };
				// VS Code debounces tree provider refreshes. An old row can remain
				// visible while its command handle is being replaced.
				const arm = () => setTimeout(() => complete(list.isConnected && list.checkVisibility()), 300);
				let quiet = arm();
				const deadline = setTimeout(() => complete(false), 2000);
				const observer = new MutationObserver(() => { clearTimeout(quiet); quiet = arm(); });
				observer.observe(list, { childList: true, subtree: true });
				${relatedTree ? `// Watch the tree as well as the header; a fresh empty view may show only welcome content.
				const tree = document.querySelector(${JSON.stringify(relatedTree)});
				if (tree) observer.observe(tree, { childList: true, subtree: true });` : ""}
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

	async useNativeControl(selector: string, label?: string, action: "left" | "right" | "hover" | "overflow" = "left", modifiers = 0): Promise<void> {
		const source = action === "right" ? "context" : action === "overflow" ? "view" : undefined;
		if (source) await this.stopMenu("inspection");
		const expression = `(() => {
			const element = ${this.nativeControl(selector, label)};
			if (!element) return { blocked: 'no visible matching control' };
			// Scroll the row, not its potentially clipped label. Scrolling a label can
			// shift the list's horizontal viewport in a narrow sidebar.
			const row = element.matches('.monaco-icon-name-container') ? element.closest('[role="treeitem"]') : null;
			const target = row ?? element;
			target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
			const bounds = target.getBoundingClientRect();
			const { left, right, top, bottom } = bounds;
			const x = Math.min(right, innerWidth) - Math.max(left, 0);
			const y = Math.min(bottom, innerHeight) - Math.max(top, 0);
			if (x <= 0 || y <= 0) return { blocked: 'outside viewport', bounds: bounds.toJSON(), viewport: [innerWidth, innerHeight] };
			let blockers;
			for (const fraction of [0.45, 0.3, 0.6, 0.15, 0.8]) {
				const point = { x: Math.max(left, 0) + x * fraction, y: Math.max(top, 0) + y / 2 };
				const hit = target.getRootNode().elementFromPoint(point.x, point.y);
				if (!target.contains(hit) || (row && hit.closest('.monaco-tl-twistie, .actions'))) {
					(blockers ??= new Set()).add(hit);
					continue;
				}
				return point;
			}
			const blocked = [...blockers].some(hit => hit?.closest('.monaco-hover')) ? 'tooltip' : 'no usable hit';
			return { blocked, bounds: bounds.toJSON(), hits: [...blockers].map(${describeElement}), dialogs: ${visibleDialogs} };
		})()`;
		let lastBlock: { blocked: string } | undefined;
		const point = await waitFor(`pointer target ${label ? `“${label}” in ` : ""}${selector}`, async () => {
			const result = await this.request("Runtime.evaluate", { expression, returnByValue: true });
			const probe = result?.result?.value as PointerPoint | { blocked: string } | undefined;
			if (probe && "blocked" in probe) {
				// Leave a tooltip's origin to unblock another row. For an inline action we already left
				// that origin: moving off the new row would hide the very :hover action we need.
				if (probe.blocked === "tooltip" && lastBlock?.blocked !== "tooltip" && !selector.includes(":hover")) await this.movePointerOffTree();
				lastBlock = probe;
				return;
			}
			if (!probe) return;
			await this.request("Input.dispatchMouseEvent", { type: "mouseMoved", ...probe });
			if (action === "hover") return probe;
			// Hover may reveal inline actions, scroll the list or replace the row. Recheck the actual hit.
			const blocked = await this.evaluateNative<string | undefined>(`(() => {
				const element = ${this.nativeControl(selector, label)};
				if (!element) return 'target replaced after hover';
				// A primary click can itself restore workbench focus after closing a webview.
				// Menu openers, unlike that click, must own focus before the keyboard handoff.
				if (${!!source} && !document.hasFocus()) return 'unfocused window';
				const row = element.matches('.monaco-icon-name-container') ? element.closest('[role="treeitem"]') : null;
				const target = row ?? element;
				const hit = document.elementFromPoint(${probe.x}, ${probe.y});
				if (!target.contains(hit) || (row && hit.closest('.monaco-tl-twistie, .actions'))) return 'hit changed after hover';
				${source ? this.startMenu(source, "target") : ""}
			})()`);
			if (!blocked) return probe;
			if (blocked === "unfocused window" && lastBlock?.blocked !== blocked) await this.bringToFront();
			lastBlock = { blocked };
		}, 7_000).catch((error: unknown) => {
			if (!lastBlock) throw error;
			throw new Error(`${String(error)}; pointer: ${JSON.stringify(lastBlock)}`, { cause: error });
		});
		if (source) this.menuSource = source;
		if (action === "hover") return;
		const button = action === "overflow" ? "left" : action;
		try {
			await this.request("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button, buttons: button === "left" ? 1 : 2, clickCount: 1, modifiers });
			await this.request("Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button, buttons: 0, clickCount: 1, modifiers });
		} catch (error) {
			if (source) await this.stopMenu("opener failed");
			throw error;
		}
	}

	/** Let the previous row's tooltip close before hit-testing the next tree gesture. */
	async movePointerOffTree(): Promise<void> {
		await this.request("Input.dispatchMouseEvent", { type: "mouseMoved", x: 0, y: 0 });
	}

	async coverNativeChildWithTooltip(selector: string, parent: string, child: string): Promise<void> {
		const point = await waitFor(`leading edge of the “${parent}” label`, async () => {
			const result = await this.request("Runtime.evaluate", { expression: `(() => {
				const label = ${this.nativeControl(selector, parent)};
				if (!label) return;
				const { left, top, height } = label.getBoundingClientRect();
				const x = left + 1, y = top + height / 2;
				if (label.contains(document.elementFromPoint(x, y))) return { x, y };
			})()`, returnByValue: true });
			return result?.result?.value as PointerPoint | undefined;
		}, 7_000);
		await this.request("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
		await waitFor(`“${parent}” tooltip intercepts pointer input over “${child}”`, async () => {
			const result = await this.request("Runtime.evaluate", { expression: `(() => {
				const row = (${this.nativeControl(selector, child)})?.closest('[role="treeitem"]');
				const icon = row?.querySelector('.custom-view-tree-node-item-icon');
				if (!icon) return false;
				const { left, top, width, height } = icon.getBoundingClientRect();
				const hit = document.elementFromPoint(left + width / 2, top + height / 2);
				return hit?.closest('.monaco-hover')?.textContent.includes(${JSON.stringify(parent)});
			})()`, returnByValue: true });
			return result?.result?.value === true;
		}, 7_000);
	}

	/** Start the real tree drag, then route its intercepted payload through Chromium. */
	async dragNativeRow(selector: string, from: string, to: string): Promise<void> {
		const drag = `Native drag “${from}” → “${to}”`;
		const evaluate = async <T>(expression: string): Promise<T | undefined> => {
			const result = await this.request("Runtime.evaluate", { expression, returnByValue: true });
			return result?.result?.value as T | undefined;
		};
		const pointFor = (label: string, source: boolean) => `(() => {
			const label = ${this.nativeControl(selector, label)};
			const iconLabel = label?.closest('.custom-view-tree-node-item-resourceLabel');
			const row = iconLabel?.closest('[role="treeitem"]');
			if (!row) return { blocked: 'row not mounted' };
			if (${source} && !row.draggable) return { blocked: 'row not draggable' };
			row.scrollIntoView({ block: 'nearest', inline: 'nearest' });
			const { left, width, top, height } = iconLabel.getBoundingClientRect();
			const bounds = row.getBoundingClientRect();
			const y = top + height / 2;
			const hits = [];
			// Inline actions can hide the label on hover in a narrow sidebar. The
			// rest of the draggable row is usable, except for its controls.
			for (const x of [left + Math.min(width / 2, 8), left + width / 2, bounds.left + bounds.width * 0.3, bounds.left + bounds.width * 0.15]) {
				const hit = document.elementFromPoint(x, y);
				if (!row.contains(hit) || hit.closest('.actions, .monaco-tl-twistie, [role="checkbox"], button, input')) {
					hits.push(hit?.className || hit?.tagName || 'outside viewport');
					continue;
				}
				if (!${source}) return { x, y };
				// Cross Chromium's drag threshold without moving into another row.
				const moveX = [x + 12, x - 12].find(candidate => row.contains(document.elementFromPoint(candidate, y)));
				if (moveX !== undefined) return { x, y, moveX };
			}
			return { blocked: 'no drag point at y=' + y + '; hits: ' + hits.join(', ') };
		})()`;
		const dragPoint = async <T extends PointerPoint>(expression: string): Promise<T> => {
			const result = await evaluate<T | { blocked: string }>(expression);
			if (!result || 'blocked' in result) throw new Error(result?.blocked ?? 'no row observation');
			return result;
		};
		await this.movePointerOffTree();
		const sourceExpression = pointFor(from, true);
		const start = await waitFor(`${drag}: hit-testable draggable source after hover`, async () => {
			const point = await dragPoint<PointerPoint>(sourceExpression);
			await this.request("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
			const hovered = await dragPoint<PointerPoint & { moveX: number }>(sourceExpression);
			if (hovered.x === point.x && hovered.y === point.y) return hovered;
			throw new Error(`drag point moved on hover: (${point.x}, ${point.y}) → (${hovered.x}, ${hovered.y})`);
		}, 7_000);
		const activation = { x: start.moveX, y: start.y };
		const targetExpression = pointFor(to, false);
		const targetRow = `(${this.nativeControl(selector, to)})?.closest('[role="treeitem"]')`;
		const acceptance = "globalThis.__ompNativeRowDrag";
		let intercepted: InterceptedDragData | undefined;
		const receive = (event: MessageEvent) => {
			const message = JSON.parse(String(event.data)) as { method?: string; params?: { data: InterceptedDragData } };
			if (message.method === "Input.dragIntercepted") intercepted = message.params?.data;
		};
		this.ws.addEventListener("message", receive);
		let phase = "enabling interception";
		let pressed = false;
		let dropped = false;
		let release = activation;
		let failure: Error | undefined;
		try {
			await this.request("Input.setInterceptDrags", { enabled: true });
			phase = "starting the source gesture";
			pressed = true;
			await this.request("Input.dispatchMouseEvent", { type: "mousePressed", x: start.x, y: start.y, button: "left", buttons: 1, clickCount: 1 });
			await this.request("Input.dispatchMouseEvent", { type: "mouseMoved", ...activation, button: "left", buttons: 1 });
			phase = "waiting for Chromium to intercept the drag";
			const data = await waitFor("Input.dragIntercepted", () => intercepted, 7_000);

			phase = "negotiating the destination";
			let entered = false;
			const mimeTypes = data.items.map(item => item.mimeType).join(", ");
			// Tree refreshes can clear Monaco's .drop-target presentation while
			// the list still accepts the same destination index. Observe native events instead.
			release = await waitFor(`Monaco to accept the destination (drag MIME types: ${mimeTypes || "none"})`, async () => {
				// A refresh or drag auto-scroll can move the target while the gesture is active.
				const point = await dragPoint<PointerPoint>(targetExpression);
				if (!entered) {
					const observing = await evaluate<boolean>(`(() => {
						const list = (${targetRow})?.closest('.monaco-list');
						if (!list) return false;
						${acceptance}?.controller.abort();
						const state = { controller: new AbortController() };
						${acceptance} = state;
						const observe = event => {
							const row = ${targetRow};
							state[event.type] = row && event.isTrusted && event.defaultPrevented &&
								event.dataTransfer?.dropEffect === 'move' && event.target.closest('[role="treeitem"]') === row ? row : undefined;
						};
						const options = { passive: true, signal: state.controller.signal };
						list.addEventListener('dragover', observe, options);
						list.addEventListener('drop', observe, options);
						return true;
					})()`);
					if (!observing) return;
					await this.request("Input.dispatchDragEvent", { type: "dragEnter", ...point, data });
					entered = true;
				}
				await this.request("Input.dispatchDragEvent", { type: "dragOver", ...point, data });
				const accepted = await evaluate<boolean>(`(() => {
					const row = ${acceptance}.dragover;
					${acceptance}.dragover = undefined;
					return !!row && row === (${targetRow}) && row.contains(document.elementFromPoint(${point.x}, ${point.y}));
				})()`);
				if (accepted) return point;
			}, 7_000);
			phase = "dispatching the accepted drop";
			await this.request("Input.dispatchDragEvent", { type: "drop", ...release, data });
			dropped = true;
			// The list only prevents the default drop action after accepting the gesture.
			assert.equal(await evaluate<boolean>(`!!${acceptance}.drop`), true, "Monaco did not handle the native drop on the destination row");
		} catch (error) {
			failure = new Error(`${drag}: ${phase}: ${String(error)}`, { cause: error });
		} finally {
			this.ws.removeEventListener("message", receive);
			const cleanupErrors: unknown[] = [];
			const cleanup = (method: string, params: Record<string, unknown>) => this.request(method, params).catch((error: unknown) => {
				cleanupErrors.push(error);
			});
			await cleanup("Runtime.evaluate", { expression: `${acceptance}?.controller.abort(); delete ${acceptance};` });
			if (intercepted && !dropped) {
				await cleanup("Input.dispatchDragEvent", { type: "dragCancel", ...activation, data: intercepted });
			}
			if (pressed) {
				await cleanup("Input.dispatchMouseEvent", { type: "mouseReleased", ...release, button: "left", buttons: 0, clickCount: 1 });
			}
			await cleanup("Input.setInterceptDrags", { enabled: false });
			if (cleanupErrors.length) {
				const errors = failure ? [failure, ...cleanupErrors] : cleanupErrors;
				throw new AggregateError(errors, `${drag}: cleanup failed: ${errors.map(String).join("; ")}`);
			}
		}
		if (failure) throw failure;
	}

	async chooseViewAction(view: "Sessions" | "Tasks", label: string, opener: "keyboard" | "pointer" = "keyboard"): Promise<void> {
		await vscode.commands.executeCommand(view === "Sessions" ? "ompPilot.sessions.focus" : "ompPilot.tasks.focus");
		const header = `.pane-header:has([aria-label="${view} actions"])`;
		await this.waitForNativeListSettled(header, `.customview-tree [role="tree"][aria-label="${view}"]`);
		// Header actions are hidden until hover in a fresh profile.
		await this.useNativeControl(header, undefined, "hover");
		const selector = `${header} [aria-label="${view} actions"] .codicon-toolbar-more`;
		if (opener === "pointer") {
			await this.useNativeControl(selector, undefined, "overflow");
			await this.chooseNativeMenu(label);
		} else await this.chooseToolbarAction(selector, label, "view");
	}

	async chooseToolbarAction(selector: string, label: string, source: "view" | "toolbar" = "toolbar"): Promise<void> {
		await this.stopMenu("inspection");
		const expression = `(() => {
			const element = ${this.nativeControl(selector)};
			if (!element || element.closest('.disabled, [aria-disabled="true"]')) return false;
			element.focus();
			if (!document.hasFocus() || document.activeElement !== element) return false;
			${this.startMenu(source, "element")}
			return true;
		})()`;
		await waitFor(`keyboard focus on ${selector}`, () => this.evaluateNative<boolean>(expression), 7_000);
		this.menuSource = source;
		try {
			await this.pressQuickInputKey("Enter");
		} catch (error) {
			await this.stopMenu("opener failed", label);
			throw error;
		}
		await this.chooseNativeMenu(label);
	}

	async openEditorContextMenu(): Promise<void> {
		await this.stopMenu("inspection");
		await this.evaluateNative(this.startMenu("editor", "document.activeElement"));
		this.menuSource = "editor";
		try {
			await vscode.commands.executeCommand("editor.action.showContextMenu");
		} catch (error) {
			await this.stopMenu("opener failed");
			throw error;
		}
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

	private startMenu(source: MenuSource, element: string): string {
		return `window.__pilotMenu?.stop(); window.__pilotMenu = (${observeNativeMenu})(${element}, '${source}'); true;`;
	}

	private async stopMenu(outcome: string, action?: string): Promise<void> {
		if (!this.menuSource) return;
		const source = this.menuSource;
		this.menuSource = undefined;
		const trace = await this.evaluateNative<MenuTrace>(`(() => {
			const trace = window.__pilotMenu.stop();
			delete window.__pilotMenu;
			return trace;
		})()`);
		recordNativeEvent({ source, action, outcome, ...trace });
		if (outcome === "activation" && (!trace.delivered || trace.error)) {
			throw new Error(`Menu item “${action}”: ${trace.error ?? "Enter did not reach the focused action"}`);
		}
	}

	private async readMenu(action?: string) {
		if (!this.menuSource) throw new Error("No native menu opener was recorded");
		const expression = `window.__pilotMenu.read(${JSON.stringify(action)})`;
		// Only poll for initial focus. Advancing navigation or arming Enter is not a repeatable observation.
		let state = await this.evaluateNative<MenuObservation | undefined>(expression);
		if (!state) {
			await waitFor("original native menu to receive focus", () => this.evaluateNative<boolean>("window.__pilotMenu.ready()"), 7_000);
			state = await this.evaluateNative<MenuObservation>(expression);
		}
		if (state.error) throw new Error(state.error);
		return state;
	}

	async assertNativeMenu(required: readonly string[], forbidden: readonly string[] = []): Promise<void> {
		try {
			// Absence only counts while the same menu still shows the positive controls.
			const { labels } = await this.readMenu();
			assert.ok(labels);
			for (const label of required) assert.ok(labels.includes(label), `Missing menu item “${label}”: ${JSON.stringify(labels)}`);
			for (const label of forbidden) assert.ok(!labels.includes(label), `Unexpected menu item “${label}”`);
		} catch (error) {
			await this.stopMenu("assertion failed");
			throw error;
		}
	}

	async chooseNativeMenu(label: string): Promise<void> {
		try {
			// Monaco arms mouseup after 100 ms. Its keyboard path is immediate; check the
			// original menu, enabled row and actual focus again after every navigation key.
			const deadline = Date.now() + 7_000;
			for (;;) {
				const { key } = await this.readMenu(label);
				if (!key || Date.now() >= deadline) throw new Error("keyboard navigation did not reach the target");
				await this.dispatchKeyPress({ key, code: key, windowsVirtualKeyCode: menuKeys[key] });
				if (key === "Enter") break;
			}
			await waitFor(`menu to close after “${label}”`, () => this.evaluateNative<boolean>("window.__pilotMenu.closed()"), 7_000);
			await this.stopMenu("activation", label);
		} catch (cause) {
			await this.stopMenu("failed", label);
			throw new Error(`Cannot activate menu item “${label}”: ${String(cause)}`, { cause });
		}
	}

	async nativeContext(): Promise<unknown> {
		const chat = await this.findChat("return true;", false);
		let chatView: unknown;
		if (chat) {
			try {
				chatView = await chat.evaluate(`return { title: doc.querySelector('.header .title')?.textContent, composer: doc.querySelector('vscode-textarea.input')?.checkVisibility(), activeWidth: frame.clientWidth, activeHeight: frame.clientHeight };`);
			} finally {
				await chat.detach?.();
			}
		}
		const result = await this.request("Runtime.evaluate", {
			expression: `({
				window: { title: document.title, focused: document.hasFocus(), visibility: document.visibilityState },
				editorGroups: [...document.querySelectorAll('.part.editor .editor-group-container')].map(group => {
					const tab = group.querySelector('.tabs-container .tab.active');
					return {
						class: group.className,
						active: group.classList.contains('active'),
						focused: document.activeElement?.closest('.editor-group-container') === group,
						tab: tab && { label: (tab.getAttribute('aria-label') ?? tab.textContent.trim()).slice(0, 120), class: tab.className },
					};
				}),
				focusedEditorGroup: (() => {
					const group = document.activeElement?.closest('.editor-group-container');
					if (!group) return;
					const tab = group.querySelector('.tabs-container .tab.active');
					return { class: group.className, tab: tab && { label: (tab.getAttribute('aria-label') ?? tab.textContent.trim()).slice(0, 120), class: tab.className } };
				})(),
				activeWebview: (() => {
					const frame = document.activeElement?.matches('iframe.webview') ? document.activeElement : undefined;
					if (!frame) return;
					const group = frame.closest('.editor-group-container');
					const tab = group?.querySelector('.tabs-container .tab.active');
					return { name: frame.name, title: frame.title.slice(0, 120), groupClass: group?.className,
						tab: tab && (tab.getAttribute('aria-label') ?? tab.textContent.trim()).slice(0, 120) };
				})(),
				focused: (() => {
					const el = document.activeElement;
					return el && { tag: el.localName, id: el.id, class: el.getAttribute('class'), label: el.getAttribute('aria-label'), placeholder: el.getAttribute('placeholder') };
				})(),
				pickers: [...document.querySelectorAll('.quick-input-widget')].filter(widget => widget.checkVisibility()).slice(0, 5).map(widget => ({
					title: widget.querySelector('.quick-input-title')?.textContent.slice(0, 120),
					placeholder: widget.querySelector('input')?.placeholder.slice(0, 120),
					items: [...widget.querySelectorAll('.quick-input-list .monaco-list-row')].slice(0, 8).map(row => ({
						label: row.querySelector('.label-name')?.textContent.trim().slice(0, 120), focused: row.classList.contains('focused'),
					})),
				})),
				dialogs: ${visibleDialogs},
				selectedSessionsRows: [...document.querySelectorAll('.customview-tree [role="tree"][aria-label="Sessions"] [role="treeitem"][aria-selected="true"]')].filter(row => row.checkVisibility()).map(row => row.innerText),
				notifications: [...document.querySelectorAll('.notification-toast-container .notification-list-item-message')].filter(item => item.checkVisibility()).map(item => item.textContent),
				sidebar: [...document.querySelectorAll('.part.sidebar .pane-header')].map(header => header.innerText.trim()),
				webviews: [...document.querySelectorAll('iframe.webview')].map(frame => [frame.title, frame.checkVisibility()]),
			})`,
			returnByValue: true,
		});
		return { workbench: result?.result?.value, chatView };
	}

	async focusedNativeDiff(): Promise<{ title: string; original: string; modified: string } | undefined> {
		const result = await this.request("Runtime.evaluate", {
			expression: `(() => {
				if (!document.hasFocus()) return;
				const diff = document.activeElement?.closest('.monaco-diff-editor');
				if (!diff?.checkVisibility()) return;
				const group = diff.closest('.part.editor .editor-group-container');
				const title = group?.querySelector('.tabs-container .tab.active .label-name')?.textContent;
				const original = diff.querySelector('.editor.original [data-uri]')?.getAttribute('data-uri');
				const modified = diff.querySelector('.editor.modified [data-uri]')?.getAttribute('data-uri');
				if (title && original && modified) return { title, original, modified };
			})()`,
			returnByValue: true,
		});
		return result?.result?.value as { title: string; original: string; modified: string } | undefined;
	}

	async focusSourceEditor(file: vscode.Uri, line: string): Promise<vscode.TextEditor> {
		const editor = await vscode.window.showTextDocument(file, { preview: false });
		// An active editor tab does not mean Monaco owns the keyboard.
		const monaco = ".part.editor .monaco-editor";
		await this.useNativeControl(`${monaco} .view-line`, line);
		await this.waitForNativeControl(`${monaco}:focus-within .view-line`, line);
		assert.equal(vscode.window.activeTextEditor, editor);
		return editor;
	}

	async pressPilotShortcut(key: "e" | "k" | "o" | "p"): Promise<void> {
		await this.bringToFront();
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

	async waitForComposerFocus(label?: string): Promise<void> {
		const what = `composer owns workbench keyboard focus${label ? ` (${label})` : ""}`;
		try {
			await this.waitForChat(what, `
				const input = doc.querySelector('vscode-textarea.input');
				const field = input?.shadowRoot?.querySelector('textarea');
				if (!field || !doc.hasFocus() || doc.activeElement !== input || input.shadowRoot.activeElement !== field) return false;
				${stopClickProbe}
				return true;
			`);
		} catch (cause) {
			const context = await this.composerFocusContext().catch((error: unknown) => ({ inspectionError: String(error) }));
			throw new Error(`${String(cause)}; composer focus: ${JSON.stringify(context)}`, { cause });
		}
	}

	private async composerFocusContext(): Promise<unknown> {
		const chats = new Map<string, unknown>();
		const pointers = new Map<string, ChatPointer>();
		await this.findChatFrame(async chat => {
			try {
				const state = await chat.evaluate(`
					const describe = ${describeElement};
					const title = doc?.querySelector('.header .title');
					const input = doc?.querySelector('vscode-textarea.input');
					const shadow = input?.shadowRoot;
					const field = shadow?.querySelector('textarea');
					${stopClickProbe}
					return { title: title?.textContent, cwd: doc?.querySelector('.header .cwd')?.textContent, titleMatches: ${this.chatTitleMatch()},
						activeFrameVisible: frame?.checkVisibility() ?? false, documentHidden: doc?.hidden ?? null,
						documentHasFocus: doc?.hasFocus() ?? false, documentActive: describe(doc?.activeElement),
						documentActiveIsComposer: !!input && doc.activeElement === input,
						nativeControl: (${chatControlHit})(input), pointerTimeline };
				`) as { nativeControl: { pointer?: ChatPointer } };
				chats.set(chat.webviewName, state);
				if (state.nativeControl.pointer) pointers.set(chat.webviewName, state.nativeControl.pointer);
			} catch (error) {
				chats.set(chat.webviewName, { inspectionError: String(error) });
			}
			return false;
		}, false, true);
		const outer = await this.request("Runtime.evaluate", { expression: `(() => {
			const describe = ${describeElement};
			const pointers = new Map(${JSON.stringify([...pointers])});
			return { active: describe(document.activeElement), iframes: [...document.querySelectorAll('iframe.webview')].map(iframe => ({
				name: iframe.name, title: iframe.title, active: document.activeElement === iframe,
				...(${workbenchWebviewHit})(iframe, pointers.get(iframe.name))
			})) };
		})()`, returnByValue: true });
		return { expected: this.chatTarget ?? null, workbench: outer?.result?.value, chats: Object.fromEntries(chats) };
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

	/** Establish a fresh baseline before triggering a notice in this disposable window. */
	async prepareNotification(): Promise<void> {
		await vscode.commands.executeCommand("notifications.clearAll");
	}

	async waitForToast(text: string): Promise<void> {
		const expression = `!!(${this.nativeControl(".notification-toast-container .notification-list-item-message", text)})`;
		await waitFor(`visible toast: ${text}`, () => this.evaluateNative<boolean>(expression));
	}

	waitForNotification(text: string, match: "exact" | "contains" = "exact", timeoutMs = 20_000): Promise<void> {
		return this.findNotification(text, match, timeoutMs);
	}

	activateNotificationAction(text: string, action: string, options: { match?: "exact" | "contains"; pointer?: boolean } = {}): Promise<void> {
		return this.findNotification(text, options.match ?? "exact", 7_000, action, options.pointer);
	}

	private async findNotification(text: string, match: "exact" | "contains", timeoutMs: number, action?: string, pointer = false): Promise<void> {
		const expected = JSON.stringify(text);
		const matches = match === "exact" ? `item.textContent === ${expected}` : `item.textContent.includes(${expected})`;
		const expression = `(() => {
			const message = [...document.querySelectorAll(':is(.notification-toast-container, .notifications-center) .notification-list-item-message')]
				.find(item => item.checkVisibility() && ${matches});
			if (!message || ${action === undefined}) return !!message;
			const button = [...message.closest('.notification-list-item').querySelectorAll('.monaco-button')].find(item =>
				item.checkVisibility() && item.textContent.trim() === ${JSON.stringify(action)});
			if (!button || button.closest('.disabled, [aria-disabled="true"]') || !document.hasFocus()) return false;
			if (${pointer}) {
				const { left, top, width, height } = button.getBoundingClientRect();
				const point = { x: left + width / 2, y: top + height / 2 };
				return button.contains(document.elementFromPoint(point.x, point.y)) && point;
			}
			button.focus();
			return document.hasFocus() && document.activeElement === button;
		})()`;
		const found = () => this.evaluateNative<boolean | PointerPoint>(expression);
		let target = await found();
		const center = !target;
		try {
			if (center) {
				// Bursts can suppress toasts entirely. The center retains the actual notification and its actions.
				await vscode.commands.executeCommand("notifications.showList");
				target = await waitFor(`notification: ${text}${action ? ` / ${action}` : ""}`, found, timeoutMs);
			}
			if (typeof target === "object") {
				for (const type of ["mousePressed", "mouseReleased"]) {
					await this.request("Input.dispatchMouseEvent", { type, ...target, button: "left", clickCount: 1 });
				}
			} else if (action) await this.pressQuickInputKey("Enter");
		} finally {
			if (center) await vscode.commands.executeCommand("notifications.hideList");
		}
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

	async choosePilotCommand(label: string, route: "palette" | "center-shortcut" | "center-from-palette"): Promise<void> {
		if (route === "center-shortcut") {
			await this.pressPilotShortcut("p");
		} else {
			await vscode.commands.executeCommand("workbench.action.showCommands");
			await this.pickByPlaceholder("Type the name of a command to run.", `OMP Pilot: ${route === "palette" ? label : "Command Center"}`);
			if (route === "palette") return;
		}
		await this.pickCommandCenterCommand(label);
	}

	pickCommandCenterCommand(label: string): Promise<void> {
		return this.pickByPlaceholder("omp: search every omp command", label);
	}

	async pickByPlaceholder(placeholder: string, label: string, acceptWithPointer = false): Promise<void> {
		// Raise the window before opening the picker, not here: focus changes can dismiss it.
		const picker = `(() => {
			const widget = [...document.querySelectorAll('.quick-input-widget')].find(widget =>
				widget.checkVisibility() && widget.querySelector('input')?.placeholder.endsWith(${JSON.stringify(placeholder)}));
			const input = widget?.querySelector('input');
			if (!input?.checkVisibility()) return false;
			if (document.activeElement !== input) input.focus();
			if (!document.hasFocus() || document.activeElement !== input) return false;
			input.setSelectionRange(input.value.startsWith('>') ? 1 : 0, input.value.length);
			return true;
		})()`;
		await waitFor(`focused quick input “${placeholder}”`, async () => {
			const result = await this.request("Runtime.evaluate", { expression: picker, returnByValue: true });
			return result?.result?.value === true;
		}, 7_000).catch(async (error: unknown) => {
			throw new Error(`${String(error)}; workbench: ${JSON.stringify(await this.nativeContext())}`, { cause: error });
		});
		recordNativeEvent({ outcome: "picker focused", by: "placeholder" });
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
			if (!document.hasFocus() || !widget || widget.querySelector('input') !== document.activeElement) return;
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
		const expression = (focus: boolean) => `(() => {
			const widget = [...document.querySelectorAll('.quick-input-widget')].find(widget => {
				const title = ${JSON.stringify(title)};
				return widget.checkVisibility() && (widget.querySelector('.quick-input-title')?.textContent.trim() === title ||
					widget.querySelector('.quick-input-message')?.textContent.trim().startsWith(title + ' ('));
			});
			if (!widget || (${focusedItem !== undefined} && widget.querySelector('.quick-input-list .monaco-list-row.focused .label-name')?.textContent.trim() !== ${JSON.stringify(focusedItem ?? "")})) return false;
			const input = widget.querySelector('input');
			if (!input?.checkVisibility()) return false;
			if (${focus} && document.activeElement !== input) input.focus();
			return document.hasFocus() && document.activeElement === input;
		})()`;
		await waitFor(`focused quick input “${title}”${focusedItem ? ` on “${focusedItem}”` : ""}`,
			() => this.evaluateNative<boolean>(expression(true)), 7_000).catch(async (error: unknown) => {
			const result = await this.request("Runtime.evaluate", { expression: "[...document.querySelectorAll('.quick-input-widget, .notification-toast-container')].filter(e => e.checkVisibility()).map(e => e.innerText)", returnByValue: true });
			throw new Error(`${String(error)}; visible workbench prompts: ${JSON.stringify(result?.result?.value)}`, { cause: error });
		});
		recordNativeEvent({ outcome: "picker focused", by: "title" });
		if ("text" in action) await this.request("Input.insertText", { text: action.text });
		if ("text" in action && action.accept !== false && !await this.evaluateNative<boolean>(expression(false))) {
			throw new Error(`Quick input “${title}” lost focus after insertion`);
		}
		if ("text" in action && action.accept === false) return;
		await this.pressQuickInputKey("key" in action ? action.key : "Enter");
	}

	private pressQuickInputKey(key: "Enter" | "Escape" | "ArrowUp" | "ArrowDown"): Promise<void> {
		const windowsVirtualKeyCode = { Enter: 13, Escape: 27, ArrowUp: 38, ArrowDown: 40 }[key];
		return this.dispatchKeyPress({ key, code: key, windowsVirtualKeyCode });
	}

	async dismissNativeOverlay(observeClose?: () => Promise<void>): Promise<void> {
		await this.dispatchKeyPress({ key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }, undefined, observeClose);
		if (this.menuSource) await this.stopMenu("dismissed");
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
			if (details.querySelector('.usage-details-close') || doc.activeElement !== details.querySelector('.usage-details-content')) return false;
			context.click();
			return details.hidden && context.getAttribute('aria-expanded') === 'false';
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

	async chooseChatSessionAction(label: string, observeClose?: () => Promise<void>): Promise<void> {
		// An action that disposes the editor must run once, after detaching from its webview.
		const activate = observeClose
			? "item.focus(); return doc.hasFocus() && doc.activeElement === item;"
			: "item.click(); return true;";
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
			${activate}
		`);
		if (observeClose) await this.pressActivationKey("Enter", observeClose);
	}

	waitForWorkingTranscriptTail(expectedLabel: string): Promise<void> {
		return this.waitForChat(`one visible Working spinner (${expectedLabel}) below the live tool at the Pilot transcript tail and elapsed time only in the footer`, `
			const transcript = doc.querySelector('.transcript[aria-label="Conversation"]');
			if (!transcript?.checkVisibility()) return false;
			const tool = transcript.querySelector('.tool[data-tool-call-id][data-status="running"]');
			const activity = transcript.lastElementChild;
			if (!tool || !activity?.matches('.transcript-activity') || !activity.checkVisibility()) return false;
			const { top, bottom } = activity.getBoundingClientRect();
			const card = tool.getBoundingClientRect();
			const expected = ${JSON.stringify(expectedLabel)};
			const spinners = activity.querySelectorAll('.pilot-spinner');
			if (spinners.length !== 1) return false;
			const glyph = spinners[0].querySelector('.pilot-spinner-frame');
			const label = glyph?.nextElementSibling;
			if (!glyph?.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || !glyph.textContent.trim()
				|| !label?.checkVisibility() || label.textContent !== expected) return false;
			const glyphBox = glyph.getBoundingClientRect();
			if (glyphBox.width <= 0 || glyphBox.height <= 0 || glyphBox.right > label.getBoundingClientRect().left) return false;
			if (Math.abs(glyphBox.left - card.left) >= 1) return false;
			const activityFontSize = parseFloat(getComputedStyle(transcript).fontSize);
			if (Math.abs(parseFloat(getComputedStyle(label).fontSize) / activityFontSize - 1.15) >= 0.01) return false;
			const viewport = transcript.getBoundingClientRect();
			const elapsed = doc.querySelector('.footer .elapsed');
			return top >= viewport.top && bottom <= viewport.bottom + 1 && card.bottom <= top
				&& doc.querySelectorAll('.transcript-activity').length === 1
				&& !transcript.querySelector('.elapsed')
				&& elapsed?.checkVisibility() && /^[0-9]+s$/.test(elapsed.textContent)
				&& !doc.querySelector('.footer .pilot-spinner')
				&& !doc.querySelector('.footer').textContent.includes(expected);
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

	/** Send immediately in the idle chat, preserving the existing draft when no text is supplied. */
	async sendComposerMessage(text?: string): Promise<void> {
		const chat = await waitFor("active composer", () => this.findChat(`
			const input = doc.querySelector('vscode-textarea.input');
			return input?.checkVisibility() && input.shadowRoot?.querySelector('textarea')?.disabled === false
				&& !!doc.querySelector('.footer [data-activity="ready"]')?.checkVisibility();
		`));
		try {
			if (text !== undefined) {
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
			}
			const trigger = 'vscode-button.send[aria-label="Send options"]';
			const expanded = await waitFor("available Send options", () => chat.evaluate(`
				const trigger = doc.querySelector(${JSON.stringify(trigger)});
				return trigger?.checkVisibility() && !trigger.disabled && trigger.getAttribute('aria-expanded');
			`), 5_000);
			if (expanded === "false") await this.activateChatControl(`${trigger}[aria-expanded="false"]`, "Send options");
			const confirm = "#busy-send-chooser:has(input.send-now:checked:enabled) vscode-button.send-draft";
			await waitFor("Send confirmation for the selected Send immediately radio", () => chat.evaluate(`
				const send = doc.querySelector(${JSON.stringify(confirm)});
				return send?.checkVisibility() && !send.disabled && send.textContent === 'Send';
			`), 5_000);
			await this.activateChatControl(confirm, "Send");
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
						&& heading.title === 'Reported duration: 0ms' && heading.tabIndex === 0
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

	waitForRetainedThinkingSummaries(expected: readonly (readonly string[])[]): Promise<void> {
		return this.waitForTranscriptRows("retained provider headlines preserve punctuation and disclose only subsequent lines", `
			const expected = ${JSON.stringify(expected)};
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

	checkOutboundTranscript(phase: string, tools: Record<string, {
		selector: string; text: string[]; markdown?: boolean; noFileActions?: boolean; status?: string;
	}>, recipient: string, steering: string): Promise<void> {
		// Follow can unmount the first message before the last reply arrives. Check each row while it is in view.
		return this.waitForTranscriptRows(`${phase}: outbound tool text and accepted steering to ${recipient}`, `
			const tools = ${JSON.stringify(tools)};
			const pending = new Map(Object.keys(tools).map(id => [id, 'tool card not mounted']));
			function checkTool(card, { selector, text, markdown, noFileActions, status }) {
				const summary = card.querySelector(':scope > summary');
				if (!summary?.checkVisibility()) return 'tool summary not visible';
				if (!card.open) summary.click();
				const matches = [...card.querySelectorAll(selector)];
				const content = matches.filter(node => node.checkVisibility());
				if (content.length !== text.length) return 'visible bodies: ' + content.length + '/' + text.length
					+ ' (' + matches.length + ' mounted; card open: ' + card.open + ')';
				if (!content.every((node, i) => node.textContent.trimEnd() === text[i])) return 'body text mismatch';
				if (!content.every(node => markdown ? !!node.querySelector('strong') : !node.querySelector('a, strong, em'))) return 'unexpected body markup';
				if (noFileActions && card.querySelector('a, .file-block')) return 'unexpected link or file action';
				if (status && !card.innerText.includes(status)) return 'missing status: ' + status
					+ ' (outbound status: ' + (card.querySelector('.tool-message-status, .tool-reply-status')?.textContent ?? 'none') + ')';
			}
			let records = 0;
			let accepted = false;
			const scanned = yield* scan(row => {
				for (const card of row.querySelectorAll('details[data-tool-call-id]')) {
					const id = card.dataset.toolCallId;
					if (!pending.has(id)) continue;
					const problem = checkTool(card, tools[id]);
					if (problem) pending.set(id, problem);
					else pending.delete(id);
				}
				if (!row.matches('.pilot-subagent-steering')) return;
				records++;
				const summary = row.querySelector('summary');
				if (!summary?.checkVisibility() || !summary.textContent.includes(${JSON.stringify(recipient)})
					|| !summary.textContent.includes('Accepted by OMP')) return;
				if (!row.open) summary.click();
				const content = row.querySelector('.record-content');
				accepted = !!content?.checkVisibility() && content.textContent === ${JSON.stringify(steering)} && !content.querySelector('a, strong');
			});
			return scanned && !pending.size && records === 1 && accepted || { pending: Object.fromEntries(pending), records, accepted };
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

	waitForCommittedCompaction(placement: string, summary: string): Promise<void> {
		// A resync can leave the Markdown disclosure outside the mounted transcript window.
		return this.waitForTranscriptRows(`${placement} shows the real committed summary`, `
			const expected = doc.createElement('template');
			expected.innerHTML = ${JSON.stringify(marked.parse(summary, { async: false }))};
			const blocks = [...expected.content.children].map(el => el.textContent.replace(/\\s+/g, ' ').trim()).filter(Boolean);
			let found = false;
			const observed = [];
			const traversed = yield* scan(row => {
				if (!row.matches('.compaction-summary')) return;
				const body = row.querySelector('details.note .md');
				const rendered = body?.textContent.replace(/\\s+/g, ' ').trim();
				const missing = blocks.find(block => !rendered?.includes(block));
				if (row.querySelector('.divider-context')?.checkVisibility() && rendered && blocks.length && !missing) found = true;
				observed.push({ row: row.dataset.rowKey, length: rendered?.length, missing: missing?.slice(0, 100) });
			});
			return traversed && found || { traversed, observed };
		`);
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
					active: (${describeElement})(doc.activeElement), viewport: [doc.documentElement.clientWidth, doc.documentElement.clientHeight] };`);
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
		await this.pressActivationKey("Enter");
	}

	pressActivationKey(key: "Enter" | "Space", observeClose?: () => Promise<void>): Promise<void> {
		const text = key === "Enter" ? "\r" : " ";
		const event = { key: key === "Enter" ? key : " ", code: key, windowsVirtualKeyCode: key === "Enter" ? 13 : 32 };
		return this.dispatchKeyPress(event, text, observeClose);
	}

	private async dispatchKeyPress(
		event: { key: string; code: string; windowsVirtualKeyCode: number },
		text: string | undefined = undefined,
		observeClose?: () => Promise<void>,
	): Promise<void> {
		const closed = observeClose?.();
		const down = this.request("Input.dispatchKeyEvent", text === undefined
			? { ...event, type: "rawKeyDown" }
			: { ...event, type: "keyDown", text, unmodifiedText: text });
		const release = () => this.request("Input.dispatchKeyEvent", { ...event, type: "keyUp" });
		if (closed) {
			// Closing the webview can lose either key ACK. Require the caller's independent
			// close evidence; explicit dispatch errors must still fail.
			const allowMissingAck = (error: unknown) => {
				if (!(error instanceof RequestTimeoutError)) throw error;
			};
			await Promise.all([down.catch(allowMissingAck), release().catch(allowMissingAck), closed]);
			return;
		}
		await down;
		await release();
	}

	private async chatPointerOrigin(frameId: string): Promise<PointerPoint | undefined> {
		// Mouse events sent to the workbench need the outer webview's content origin.
		const owner = await this.request("DOM.getFrameOwner", { frameId });
		const box = await this.request("DOM.getBoxModel", { backendNodeId: owner?.backendNodeId });
		const quad = box?.model?.content;
		if (quad) return { x: quad[0]!, y: quad[1]! };
	}

	async activateChatControl(selector: string, label: string): Promise<void> {
		const geometry = (prepare: boolean) => `
			const describe = ${describeElement};
			const control = [...doc.querySelectorAll(${JSON.stringify(selector)})].find(el =>
				el.textContent === ${JSON.stringify(label)} || el.getAttribute('aria-label') === ${JSON.stringify(label)});
			${prepare ? "control?.scrollIntoView({ block: 'nearest', inline: 'nearest' });" : ""}
			const hit = (${chatControlHit})(control);
			${prepare ? `if (hit.matches) { ${startClickProbe} }` : ""}
			return hit;
		`;
		type ControlHit = { matches: boolean; hovered?: boolean; nativeInput?: boolean; pointer?: ChatPointer };
		const observed = new Map<string, unknown>();
		let intendedWebview: string | undefined;
		const mapPoint = async (chat: ChatFrame, pointer: ChatPointer) => {
			const result = await this.request("Runtime.evaluate", { expression: `(() => {
				const describe = ${describeElement};
				const iframe = [...document.querySelectorAll('iframe.webview')].find(el => el.name === ${JSON.stringify(chat.webviewName)});
				return iframe ? (${workbenchWebviewHit})(iframe, ${JSON.stringify(pointer)}) : null;
			})()`, returnByValue: true });
			return result?.result?.value as { matches: boolean; point: PointerPoint } | null | undefined;
		};
		const stopTrace = (chat: ChatFrame) => chat.evaluate(`${stopClickProbe} return pointerTimeline;`)
			.catch((error: unknown) => ({ inspectionError: String(error) }));
		const { chat, point, nativeInput } = await waitFor(`trusted hover on visible webview control “${label}”`, async () => {
			let initial!: ControlHit & { pointer: ChatPointer };
			const chat = await this.findChatFrame(async candidate => {
				if (intendedWebview !== undefined && candidate.webviewName !== intendedWebview) return false;
				const local = await candidate.evaluate(geometry(true)) as ControlHit | false;
				if (!local || !local.matches || !local.pointer) {
					if (!observed.has(candidate.webviewName)) observed.set(candidate.webviewName, { local });
					return false;
				}
				intendedWebview = candidate.webviewName;
				initial = { ...local, pointer: local.pointer };
				return true;
			}, true);
			if (!chat) return;
			const evidence: { initial: ControlHit; originalDispatchPoint?: PointerPoint; outer?: unknown; hovered?: unknown; final?: unknown; pointerTimeline?: unknown } = { initial };
			observed.set(chat.webviewName, evidence);
			let ready = false;
			try {
				const outer = await mapPoint(chat, initial.pointer);
				if (!outer?.matches) return;
				evidence.outer = outer;
				evidence.originalDispatchPoint = outer.point;
				await chat.evaluate(`doc.defaultView.__pilotClickProbe.dispatchPoint = ${JSON.stringify(outer.point)};`);
				await this.request("Input.dispatchMouseEvent", { type: "mouseMoved", ...outer.point });
				const hovered = await chat.evaluate(geometry(false)) as ControlHit | false;
				evidence.hovered = hovered;
				if (!hovered || !hovered.matches || !hovered.hovered || !hovered.pointer) return;
				// Confirm the actual hover still maps to the click point after any layout change.
				const final = await mapPoint(chat, hovered.pointer);
				evidence.final = final;
				if (!final?.matches || final.point.x !== outer.point.x || final.point.y !== outer.point.y) return;
				ready = true;
				return { chat, point: outer.point, nativeInput: initial.nativeInput };
			} finally {
				if (!ready) {
					evidence.pointerTimeline = await stopTrace(chat);
					await chat.detach?.();
				}
			}
		}, 10_000).catch((cause: unknown) => {
			throw new Error(`${String(cause)}; target=${JSON.stringify(this.chatTarget ?? null)}, pointer checks=${JSON.stringify(Object.fromEntries(observed))}`, { cause });
		});
		try {
			await this.request("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", buttons: 1, clickCount: 1 });
			await this.request("Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button: "left", buttons: 0, clickCount: 1 });
			if (!nativeInput) await stopTrace(chat);
		} catch (cause) {
			const timeline = await stopTrace(chat);
			throw new Error(`${String(cause)}; pointer=${JSON.stringify(point)}, timeline=${JSON.stringify(timeline)}`, { cause });
		} finally { await chat.detach?.(); }
	}

	/** Select rendered prose with the pointer and let Chromium drag that selection onto a blank draft line. */
	async dragAssistantProseToDraftLine(text: string, line: number): Promise<DragObservation> {
		const chat = await waitFor("chat for the pointer drag", () => this.findChat("return !!doc.querySelector('vscode-textarea.input');"), 5_000);
		try {
			const geometry = `
				const prose = [...doc.querySelectorAll('.transcript .msg.assistant .md p')].find(el =>
					el.textContent === ${JSON.stringify(text)} && el.checkVisibility());
				const node = prose?.firstChild;
				if (node?.nodeType !== 3 || node.data !== ${JSON.stringify(text)}) return 'assistant prose is not a visible text node';
				const input = doc.querySelector('vscode-textarea.input');
				const field = input?.shadowRoot?.querySelector('textarea');
				if (!field || field.disabled || field.value.split('\\n')[${line}] !== '') return 'the native textarea has no such blank line';
				prose.scrollIntoView({ block: 'nearest', inline: 'nearest' });
				const range = doc.createRange();
				range.setStart(node, 0);
				range.setEnd(node, 1);
				const first = range.getBoundingClientRect();
				range.setEnd(node, node.length);
				range.setStart(node, node.length - 1);
				const last = range.getBoundingClientRect();
				if (first.top !== last.top) return 'assistant prose wraps across lines';
				const left = first.left + first.width * 0.25;
				const right = last.right - last.width * 0.25;
				const y = first.top + first.height / 2;
				if (!prose.contains(doc.elementFromPoint(left, y)) || !prose.contains(doc.elementFromPoint(right, y)))
					return 'assistant prose endpoints are obscured';
				// A blank line has exactly one caret position, regardless of the font or text width.
				const bounds = field.getBoundingClientRect();
				const lineHeight = parseFloat(doc.defaultView.getComputedStyle(field).lineHeight);
				const tx = bounds.left + Math.min(20, bounds.width / 2);
				const ty = bounds.top + (${line} + 0.5) * lineHeight - field.scrollTop;
				if (!Number.isFinite(ty) || doc.elementFromPoint(tx, ty) !== input || input.shadowRoot.elementFromPoint(tx, ty) !== field)
					return 'the blank line is outside the visible native textarea';
				const origin = frame.getBoundingClientRect();
				return { left: { x: origin.left + left, y: origin.top + y }, right: { x: origin.left + right, y: origin.top + y },
					from: { x: origin.left + (left + right) / 2, y: origin.top + y }, to: { x: origin.left + tx, y: origin.top + ty } };
			`;
			const origin = await this.chatPointerOrigin(chat.frameId);
			if (!origin) throw new Error("Could not locate the chat webview in the workbench for the drag");
			let geometryIssue: string | undefined;
			const points = await waitFor("unobscured pointer selection and drop points", async () => {
				const result = await chat.evaluate(geometry) as Record<"left" | "right" | "from" | "to", PointerPoint> | string;
				if (typeof result === "string") { geometryIssue = result; return; }
				return result;
			}, 5_000).catch((cause: unknown) => { throw new Error(`Could not locate the drag endpoints: ${geometryIssue ?? String(cause)}`, { cause }); });
			for (const point of Object.values(points)) { point.x += origin.x; point.y += origin.y; }
			const { left, right, from, to } = points;
			await this.request("Input.dispatchMouseEvent", { type: "mouseMoved", ...left });
			await this.request("Input.dispatchMouseEvent", { type: "mousePressed", ...left, button: "left", buttons: 1, clickCount: 1 });
			try {
				await this.request("Input.dispatchMouseEvent", { type: "mouseMoved", ...right, button: "left", buttons: 1 });
			} finally {
				await this.request("Input.dispatchMouseEvent", { type: "mouseReleased", ...right, button: "left", buttons: 0, clickCount: 1 });
			}
			let selected: unknown;
			await waitFor(`pointer to select ${JSON.stringify(text)}`, async () => {
				selected = await chat.evaluate("return doc.getSelection()?.toString();");
				return selected === text;
			}, 3_000).catch((cause: unknown) => {
				throw new Error(`${String(cause)}; selection=${JSON.stringify(selected)}, pointer=${JSON.stringify({ left, right })}`, { cause });
			});
			await chat.evaluate(`
				const field = doc.querySelector('vscode-textarea.input').shadowRoot.querySelector('textarea');
				const controller = new doc.defaultView.AbortController();
				const events = [];
				doc.defaultView.__pilotDragProbe = { controller, events };
				for (const type of ['dragstart', 'dragenter', 'dragover', 'drop', 'beforeinput', 'input']) {
					doc.addEventListener(type, event => events.push({ type, trusted: event.isTrusted,
						onField: event.composedPath().includes(field), canceled: event.defaultPrevented, target: event.target?.localName,
						...(type === 'dragstart' ? { text: event.dataTransfer?.getData('text/plain') } : {}) }),
						{ capture: true, signal: controller.signal });
				}
			`);
			const observe = async () => await chat.evaluate(`
				return { selection: doc.getSelection()?.toString() ?? '', events: doc.defaultView.__pilotDragProbe.events };
			`) as DragObservation;
			await this.request("Input.dispatchMouseEvent", { type: "mouseMoved", ...from });
			await this.request("Input.dispatchMouseEvent", { type: "mousePressed", ...from, button: "left", buttons: 1, clickCount: 1 });
			let pointer = from;
			let released = false;
			try {
				for (const fraction of [0.2, 0.6, 1]) {
					pointer = { x: from.x + (to.x - from.x) * fraction, y: from.y + (to.y - from.y) * fraction };
					await this.request("Input.dispatchMouseEvent", { type: "mouseMoved", ...pointer, button: "left", buttons: 1 });
				}
				await this.request("Input.dispatchMouseEvent", { type: "mouseReleased", ...to, button: "left", buttons: 0, clickCount: 1 });
				released = true;
				const observation = await waitFor("trusted drop and input on the native textarea", async () => {
					const current = await observe();
					return current.events.some(event => event.type === "drop" && event.trusted && event.onField)
						&& current.events.some(event => event.type === "input" && event.trusted && event.onField) ? current : undefined;
				}, 3_000);
				if (!observation.events.some(event => event.type === "dragstart" && event.trusted && event.text === text))
					throw new Error(`Chromium did not start a trusted drag with the selected prose: ${JSON.stringify(observation)}`);
				return observation;
			} catch (cause) {
				const observation = await observe().catch(() => undefined);
				throw new Error(`${String(cause)}; drag=${JSON.stringify({ selection: selected, from, to, pointer, observation })}`, { cause });
			} finally {
				if (!released) await this.request("Input.dispatchMouseEvent", { type: "mouseReleased", ...pointer, button: "left", buttons: 0, clickCount: 1 }).catch(() => {});
				await chat.evaluate(`doc.defaultView.__pilotDragProbe.controller.abort(); delete doc.defaultView.__pilotDragProbe;`);
			}
		} finally { await chat.detach?.(); }
	}

	private async waitForChat(what: string, body: string, matchTitle = true): Promise<void> {
		await waitFor(what, async () => {
			const chat = await this.findChat(body, matchTitle);
			if (!chat) return false;
			await chat.detach?.();
			return true;
		}, 10_000);
	}

	private chatTitleMatch(): string {
		if (typeof this.chatTarget === "string") return `title?.textContent === ${JSON.stringify(this.chatTarget)}`;
		if (typeof this.chatTarget === "object") return `doc?.querySelector('.header .cwd')?.textContent === ${JSON.stringify(this.chatTarget.cwd.replace(homedir(), "~"))}`;
		return "true";
	}

	private async findChat(body: string, matchTitle = true): Promise<ChatFrame | undefined> {
		return this.findChatFrame(async chat => await chat.evaluate(body) === true, matchTitle);
	}

	private async findChatFrame(accept: (chat: ChatFrame) => Promise<boolean>, matchTitle: boolean, inspectAll = false): Promise<ChatFrame | undefined> {
		const visibilityGuard = `if (!frame?.checkVisibility() || !doc || doc.hidden) return false;`;
		const titleGuard = matchTitle && this.chatTarget !== undefined ? `{
			const title = doc.querySelector('.header .title');
			if (!(${this.chatTitleMatch()})) return false;
		}` : "";
		const evaluate = async (body: string, sessionId?: string, contextId?: number): Promise<unknown> => {
			const expression = `(async () => {
				const frame = document.querySelector('#active-frame');
				const doc = frame?.contentDocument;
				${inspectAll ? "" : visibilityGuard + titleGuard}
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
			this.request("Runtime.evaluate", { expression: `Array.from(document.querySelectorAll('iframe.webview'))${inspectAll ? "" : `.filter(frame =>
				frame.checkVisibility({ visibilityProperty: true }) && frame.getBoundingClientRect().width && frame.getBoundingClientRect().height)`}.map(frame => frame.name)`, returnByValue: true }),
		]);
		const { targetInfos = [] } = targets ?? {};
		const names = new Set(visible?.result?.value as string[]);
		const webviewName = (url: string) => {
			if (!url.startsWith("vscode-webview://")) return;
			const name = new URL(url).searchParams.get("id") ?? "";
			if (names.has(name)) return name;
		};
		for (const target of targetInfos) {
			if (target.type !== "iframe") continue;
			const name = webviewName(target.url);
			if (name === undefined) continue;
			const { sessionId } = await this.request("Target.attachToTarget", { targetId: target.targetId, flatten: true }) ?? {};
			if (!sessionId) continue;
			const chat: ChatFrame = { frameId: target.targetId, webviewName: name, evaluate: body => evaluate(body, sessionId),
				detach: async () => { await this.request("Target.detachFromTarget", { sessionId }); } };
			let found = false;
			try {
				found = await accept(chat);
				if (found) return chat;
			} finally {
				if (!found) await chat.detach?.();
			}
		}
		const { frameTree } = await this.request("Page.getFrameTree", {}) ?? {};
		for (const { frame } of frameTree?.childFrames ?? []) {
			const name = webviewName(frame.url);
			if (name === undefined || targetInfos.some(target => target.targetId === frame.id)) continue;
			const { executionContextId } = await this.request("Page.createIsolatedWorld", { frameId: frame.id, worldName: "pilot-desktop-test" }) ?? {};
			if (executionContextId === undefined) continue;
			const chat: ChatFrame = { frameId: frame.id, webviewName: name, evaluate: body => evaluate(body, undefined, executionContextId) };
			if (await accept(chat)) return chat;
		}
	}

	close(): void {
		this.ws.close();
	}
}
