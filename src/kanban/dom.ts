// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import type { Priority } from "./board";

type Child = Node | string | null | undefined | false;

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", ...children: Child[]): HTMLElementTagNameMap[K] {
	const e = document.createElement(tag);
	if (cls) e.className = cls;
	for (const c of children) if (c !== null && c !== undefined && c !== false) e.append(c);
	return e;
}

const ICONS: Record<string, string> = {
	chat: '<path d="M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>',
	stop: '<rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor"/>',
	play: '<path d="M5 3.5l7 4.5-7 4.5z" fill="currentColor"/>',
	archive: '<path d="M2 3.5h12v3H2zM3 6.5v6h10v-6M6.5 9h3" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>',
	unarchive: '<path d="M2 3.5h12v3H2zM3 6.5v6h10v-6M8 12V8.5M6.5 10 8 8.5 9.5 10" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>',
	palette: '<circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="6" cy="6.3" r="1" fill="currentColor"/><circle cx="9.8" cy="6.3" r="1" fill="currentColor"/><circle cx="6.5" cy="10" r="1" fill="currentColor"/>',
	more: '<circle cx="3.5" cy="8" r="1.3" fill="currentColor"/><circle cx="8" cy="8" r="1.3" fill="currentColor"/><circle cx="12.5" cy="8" r="1.3" fill="currentColor"/>',
	chevron: '<path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>',
	plus: '<path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>',
	minus: '<path d="M3 8h10" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>',
	pin: '<path d="M6 2.5h4l-.5 4 2 2v1h-7v-1l2-2zM8 9.5V14" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/>',
	bell: '<path d="M4 11V7a4 4 0 018 0v4l1 1H3zM6.5 13.5a1.5 1.5 0 003 0" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>',
	check: '<path d="M3 8.5l3 3 7-7" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>',
	circle: '<circle cx="8" cy="8" r="4.5" fill="none" stroke="currentColor" stroke-width="1.4"/>',
	clock: '<circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M8 5v3.2l2 1.3" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>',
	expand: '<path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>',
	folder: '<path d="M1.5 4h4.5l1.5 1.5h7v7h-13z" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/>',
	"p-urgent": '<rect x="1.5" y="1.5" width="13" height="13" rx="3" fill="currentColor"/><path d="M8 4.5v4.3" stroke="var(--vscode-editor-background)" stroke-width="1.8" stroke-linecap="round"/><circle cx="8" cy="11.4" r="1.05" fill="var(--vscode-editor-background)"/>',
	"p-high": '<rect x="2" y="9" width="3" height="5" rx=".8" fill="currentColor"/><rect x="6.5" y="6" width="3" height="8" rx=".8" fill="currentColor"/><rect x="11" y="2.5" width="3" height="11.5" rx=".8" fill="currentColor"/>',
	"p-normal": '<rect x="2" y="9" width="3" height="5" rx=".8" fill="currentColor"/><rect x="6.5" y="6" width="3" height="8" rx=".8" fill="currentColor"/><rect x="11" y="2.5" width="3" height="11.5" rx=".8" fill="currentColor" opacity=".25"/>',
	"p-low": '<rect x="2" y="9" width="3" height="5" rx=".8" fill="currentColor"/><rect x="6.5" y="6" width="3" height="8" rx=".8" fill="currentColor" opacity=".25"/><rect x="11" y="2.5" width="3" height="11.5" rx=".8" fill="currentColor" opacity=".25"/>',
};

export function icon(name: string, cls = ""): HTMLElement {
	const span = el("span", `ic ${cls}`.trim());
	span.setAttribute("aria-hidden", "true");
	span.innerHTML = `<svg viewBox="0 0 16 16" width="16" height="16">${ICONS[name] ?? ""}</svg>`;
	return span;
}

export function priorityIcon(p: Priority): HTMLElement {
	return icon(`p-${p}`, `prio prio-${p}`);
}

export function button(cls: string, title: string, content: Child[], run: (anchor: HTMLButtonElement) => void): HTMLButtonElement {
	const b = el("button", cls, ...content);
	b.type = "button";
	b.title = title;
	b.setAttribute("aria-label", title);
	b.addEventListener("click", ev => {
		ev.stopPropagation();
		run(b);
	});
	return b;
}
