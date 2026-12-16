// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import type { VscodeButton, VscodeTextarea, VscodeTextfield } from "./controls";
import type { FromWebview } from "../shared/webview";

interface VsCodeApi {
	postMessage(msg: FromWebview): void;
	setState(state: unknown): void;
	getState(): unknown;
}
declare function acquireVsCodeApi(): VsCodeApi;
export const vscode = acquireVsCodeApi();
export const post = (msg: FromWebview): void => vscode.postMessage(msg);

type Child = Node | string | null | undefined | false;
export type Attrs = Record<string, string | boolean | undefined | ((ev: Event) => void)>;

type ElementFor<K extends keyof HTMLElementTagNameMap> = K extends "button" ? VscodeButton : HTMLElementTagNameMap[K];

function isButton(el: HTMLElement): el is VscodeButton {
	return el.localName === "vscode-button";
}

/** Elements activates on keydown; do not type the same key into a newly focused textarea. */
export function consumeButtonActivation(event: Event): void {
	if (!(event instanceof KeyboardEvent) || (event.key !== "Enter" && event.key !== " ") || !(event.target instanceof HTMLElement) || !isButton(event.target)) return;
	event.preventDefault();
	const key = event.key;
	const held = new AbortController();
	const options = { capture: true, signal: held.signal };
	window.addEventListener("keydown", next => {
		if (next.key !== key) return;
		if (!next.repeat) { held.abort(); return; }
		next.preventDefault();
		next.stopPropagation();
	}, options);
	window.addEventListener("keyup", next => { if (next.key === key) held.abort(); }, options);
	window.addEventListener("blur", () => held.abort(), { signal: held.signal, once: true });
}

function isTextField(el: HTMLElement): el is VscodeTextarea | VscodeTextfield {
	return el.localName === "vscode-textfield" || el.localName === "vscode-textarea";
}

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs?: Attrs, ...children: Child[]): ElementFor<K>;
export function h(tag: keyof HTMLElementTagNameMap, attrs: Attrs = {}, ...children: Child[]): HTMLElement {
	const el = tag === "button" ? document.createElement("vscode-button") : document.createElement(tag);
	for (const [k, v] of Object.entries(attrs)) {
		if (v === undefined || v === false) continue;
		if (typeof v === "function") el.addEventListener(k.replace(/^on/, ""), v);
		else if (k === "class") el.className = String(v);
		else if (v === true) el.setAttribute(k, "");
		else el.setAttribute(k, v);
	}
	for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c);
	if (isButton(el)) {
		el.type = attrs.type === "submit" || attrs.type === "reset" ? attrs.type : "button";
		if (el.classList.contains("secondary")) el.secondary = true;
		// Icon-only buttons need a name on the actual interactive Elements host.
		if (typeof attrs.title === "string" && !attrs["aria-label"] && !el.textContent?.trim()) el.setAttribute("aria-label", attrs.title);
	}
	if (isTextField(el)) {
		// Fields delegate focus into shadow DOM. Forward accessibility to the public native field,
		// resolving external label references because IDs do not cross the shadow boundary.
		void el.updateComplete.then(() => {
			const field = el.wrappedElement;
			if (typeof attrs.spellcheck === "string") field.spellcheck = attrs.spellcheck !== "false";
			for (const [name, value] of Object.entries(attrs)) {
				if (!name.startsWith("aria-") || typeof value !== "string") continue;
				if (name === "aria-labelledby" || name === "aria-describedby") {
					const text = value.split(/\s+/).map(id => document.getElementById(id)?.textContent?.trim() ?? "").filter(Boolean).join(" ");
					if (text) field.setAttribute(name === "aria-labelledby" ? "aria-label" : "aria-description", text);
				} else field.setAttribute(name, value);
			}
		});
	}
	return el;
}

export function rec(v: unknown): Record<string, unknown> | undefined {
	// Plain JSON objects from the extension; arrays/primitives excluded.
	return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

export function str(v: unknown): string {
	return typeof v === "string" ? v : "";
}

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export function escapeHtml(s: string): string {
	return s.replace(/[&<>"']/g, c => ESCAPES[c] ?? c);
}

/** Inline SVG icons (codicon-like), sized by CSS. */
const ICONS: Record<string, string> = {
	copy: '<path d="M4 4h7v9H4z" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M6 2h7v9" fill="none" stroke="currentColor" stroke-width="1.3"/>',
	check: '<path d="M3 8.5l3 3 7-7" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>',
	diff: '<path d="M5 2v8M1 6h8M8 13h7" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>',
	file: '<path d="M4 1.5h5l3 3v10H4z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M9 1.5v3h3" fill="none" stroke="currentColor" stroke-width="1.3"/>',
	folder: '<path d="M1.5 4h4.5l1.5 1.5h7v7h-13z" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/>',
	clip: '<path d="M11 7.5l-4.6 4.6a2.6 2.6 0 01-3.7-3.7L8 3.1a1.7 1.7 0 012.5 2.5L5.4 10.7a.8.8 0 01-1.2-1.2L8.5 5.2" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>',
	clipboard: '<path d="M5.5 3.5H3v11h10v-11h-2.5M6 2.5h1a1 1 0 0 1 2 0h1l.5 2h-5zM5.5 8h5m-5 2.5H9" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>',
	send: '<path d="M2 8l12-5.5L9.5 14 8 9z" fill="currentColor"/>',
	stop: '<rect x="3.5" y="3.5" width="9" height="9" rx="1.5" fill="currentColor"/>',
	lock: '<path d="M5.5 7V4a2.5 2.5 0 0 1 5 0v3" fill="none" stroke="currentColor" stroke-width="1.3"/><rect x="3" y="7" width="10" height="7" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="8" cy="10.5" r=".8" fill="currentColor"/>',
	unlock: '<path d="M10.5 7V4a2.25 2.25 0 0 1 4.5 0v.5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><rect x="3" y="7" width="10" height="7" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="8" cy="10.5" r=".8" fill="currentColor"/>',
	"jump-start": '<path d="M3 3h10M4 9l4-4 4 4M8 5v8" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>',
	"jump-latest": '<path d="M3 13h10M4 7l4 4 4-4M8 11V3" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>',
	more: '<circle cx="3" cy="8" r="1.4" fill="currentColor"/><circle cx="8" cy="8" r="1.4" fill="currentColor"/><circle cx="13" cy="8" r="1.4" fill="currentColor"/>',
	x: '<path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>',
	link: '<path d="M7 9a3 3 0 004.2 0l2.3-2.3a3 3 0 00-4.2-4.2L8.6 3.2M9 7a3 3 0 00-4.2 0L2.5 9.3a3 3 0 004.2 4.2l.7-.7" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>',
	edit: '<path d="M10.5 2.5l3 3L6 13H3v-3z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>',
	box: '<rect x="3" y="3" width="10" height="10" rx="1" fill="none" stroke="currentColor" stroke-width="1.3"/>',
	search: '<circle cx="7" cy="7" r="4" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="m10 10 3.5 3.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>',
	fork: '<circle cx="4" cy="3.5" r="1.6" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="12" cy="3.5" r="1.6" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="8" cy="12.5" r="1.6" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M4 5.1v1.4c0 1.4 1 2.2 2.4 2.6L8 9.5v1.4M12 5.1v1.4c0 1.4-1 2.2-2.4 2.6L8 9.5" fill="none" stroke="currentColor" stroke-width="1.3"/>',
	chevron: '<path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>',
	undo: '<path d="M5.5 3L2.5 6l3 3" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/><path d="M3 6h6.5a3.5 3.5 0 010 7H6" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>',
	redo: '<path d="M10.5 3l3 3-3 3" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/><path d="M13 6H6.5a3.5 3.5 0 000 7H10" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>',
	mic: '<rect x="5.5" y="1.5" width="5" height="8" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M3 7.5a5 5 0 0010 0M8 12.5v2" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>',
	terminal: '<rect x="1.5" y="2.5" width="13" height="11" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M4 6l2.5 2L4 10M8 10.5h4" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>',
	javascript: '<rect x=".5" y=".5" width="15" height="15" rx="1" fill="#f7df1e" stroke="currentColor" stroke-opacity=".4"/><path d="M7 6.7v5.1c0 2.5-3 2.6-3.9.7m10.4-4.3c-.9-1.6-3.6-1.5-3.6.3 0 2.1 3.8 1.2 3.8 3.6 0 2-3.2 2.2-4.3.4" fill="none" stroke="#181818" stroke-width="1.6"/>',
	python: '<path d="M8 .5C4.8.5 4 1.3 4 3v1h4v.8H3C1.2 4.8.5 6.2.5 8S1.2 11.3 3 11.3h.3V10a2.4 2.4 0 0 1 2.4-2.4H10a2 2 0 0 0 2-2V3C12 1.3 11.2.5 8 .5Z" fill="#3776ab"/><path d="M8 15.5c3.2 0 4-.8 4-2.5v-1H8v-.8h5c1.8 0 2.5-1.4 2.5-3.2S14.8 4.7 13 4.7h-.3V6a2.4 2.4 0 0 1-2.4 2.4H6a2 2 0 0 0-2 2V13c0 1.7.8 2.5 4 2.5Z" fill="#ffda43"/><circle cx="6" cy="2.5" r=".8" fill="white"/><circle cx="10" cy="13.5" r=".8" fill="#594500"/>',
	bash: '<path d="M8 .6l6.6 3.7v7.4L8 15.4l-6.6-3.7V4.3Z" fill="#29363b" stroke="currentColor" stroke-width=".9"/><path d="M8.2 6.3C7.2 4.5 4.2 4.9 4.2 6.6c0 2 4 1.1 4 3 0 1.7-3.2 2.1-4.3.2M6.1 4v8.2" fill="none" stroke="white" stroke-width="1.2"/><path d="M9.3 10.8h3.3" stroke="#4ee481" stroke-width="1.5"/>',
	lightbulb: '<path d="M6 11V9.5a4 4 0 114 0V11M6 11h4M6.5 13h3M7 15h2" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>',
	image: '<rect x="1.5" y="2.5" width="13" height="11" rx="1" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="5" cy="6" r="1.2" fill="currentColor"/><path d="M2 12l4-4 2.5 2.5L11 8l3 3" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>',
	book: '<path d="M8 4v9m0-9C6 2.5 4 2.5 1.5 3v9c2.5-.5 4.5-.5 6.5 1 2-1.5 4-1.5 6.5-1V3C12 2.5 10 2.5 8 4Z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>',
	person: '<circle cx="8" cy="5" r="2.5" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M2.5 14v-1a4 4 0 0 1 4-4h3a4 4 0 0 1 4 4v1" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>',
	agent: '<rect x="2" y="5" width="12" height="8.5" rx="2" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M8 5V2.5M1 8v3m14-3v3M5 9h.1m5.8 0h.1" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>',
	tool: '<path d="M9 3a3.6 3.6 0 0 1 4.3-.7L11 4.6 11.4 6l1.4.4L15 4.1a3.6 3.6 0 0 1-4.7 4.7l-5.4 5.4a1.6 1.6 0 0 1-2.3-2.3L8 6.5A3.6 3.6 0 0 1 9 3Z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>',
	comment: '<path d="M2 3h12v8H7l-3 2.5V11H2zM5 6h6M5 8.5h4" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>',
	warn: '<path d="m8 2 6.5 11.5h-13zm0 4.5v3m0 2h.01" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>',
	info: '<circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M8 5h.01M8 7.5v3.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>',
	help: '<circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M6.3 6a1.7 1.7 0 1 1 2.7 1.4C8.2 8 8 8.3 8 9m0 2h.01" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>',
	code: '<path d="m5 5-3 3 3 3m6-6 3 3-3 3M9.5 3.5l-3 9" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>',
	thought: '<path d="M5 11.5a3 3 0 0 1-2-5 3 3 0 0 1 4-3 3.5 3.5 0 0 1 5.5 1.5 3.3 3.3 0 0 1-.5 6.5Z" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="3" cy="13.5" r=".8" fill="currentColor"/>',
	archive: '<path d="M2 2.5h12V6H2zM3 6v7.5h10V6M6 8.5h4" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>',
	inbox: '<path d="M2 8.5 4 3h8l2 5.5v5H2zm0 0h3.5l1 2h3l1-2H14" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>',
	globe: '<circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="1.3"/><ellipse cx="8" cy="8" rx="2.7" ry="6" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M2 8h12" stroke="currentColor" stroke-width="1.3"/>',
	clock: '<circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M8 4.5V8l2.5 1.5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>',
	list: '<path d="M6 4h7M6 8h7m-7 4h7M3 4h.01M3 8h.01M3 12h.01" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>',
	bug: '<path d="m5 2 1.5 2m4.5-2L9.5 4M2 5l2 1M2 9h2m-2 4 2.5-1.5M14 5l-2 1m2 3h-2m2 4-2.5-1.5M4 7h8M8 7v6" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><rect x="4" y="4" width="8" height="9" rx="3.5" fill="none" stroke="currentColor" stroke-width="1.3"/>',
	"file-add": '<path d="M9 1.5H3v13h6M9 1.5v4h4m-4-4 4 4V8m-1 1.5v5m-2.5-2.5h5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>',
	"folder-search": '<path d="M8 13H2V3.5h4l1.5 2H14v2" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/><circle cx="10.5" cy="10.5" r="2.5" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="m12.3 12.3 2 2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>',
	graph: '<path d="M2.5 2.5v11h11m-9-3 3-3 2.5 1.5 3.5-4.5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>',
	layout: '<rect x="1.5" y="2.5" width="13" height="11" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M6 3v10m4-10v10" stroke="currentColor" stroke-width="1.3"/>',
};
export function icon(name: string, cls = ""): HTMLElement {
	const span = h("span", { class: `ic ${cls}`.trim(), "aria-hidden": "true" });
	span.innerHTML = `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">${Object.hasOwn(ICONS, name) ? ICONS[name] : ""}</svg>`;
	return span;
}

export type CardIconTone = "neutral" | "pending" | "busy" | "completed" | "warning" | "error";

/** A noninteractive card identity icon, named only when it also carries state. */
export function cardIcon(name: string, tone: CardIconTone = "neutral", label?: string): HTMLElement {
	const element = icon(name, "card-icon");
	element.dataset.icon = name;
	setCardIconState(element, tone, label);
	return element;
}

export function setCardIconState(element: HTMLElement, tone: CardIconTone, label?: string): void {
	if (element.dataset.tone === tone && element.getAttribute("aria-label") === (label || null)) return;
	element.dataset.tone = tone;
	if (label) {
		element.removeAttribute("aria-hidden");
		element.setAttribute("role", "img");
		element.setAttribute("aria-label", label);
		element.title = label;
	} else {
		element.setAttribute("aria-hidden", "true");
		element.removeAttribute("role");
		element.removeAttribute("aria-label");
		element.removeAttribute("title");
	}
}

/** Copy via the extension (webview clipboard access is not reliable remotely). */
export function copyButton(getText: () => string, title = "Copy"): VscodeButton {
	const btn = h("button", { class: "icon-btn", title }, icon("copy"));
	btn.addEventListener("click", e => {
		e.preventDefault();
		e.stopPropagation();
		post({ type: "copy", text: getText() });
		btn.replaceChildren(icon("check"));
		setTimeout(() => btn.replaceChildren(icon("copy")), 1200);
	});
	return btn;
}
