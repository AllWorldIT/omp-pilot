// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Turns URLs, omp internal URLs and existing file paths in rendered text into clickable links.
import { supportedLinkKind } from "../shared/link-kind";
import { h, post } from "./dom";
import { PathResolution } from "./path-resolution";

const URL_RE = /\b(?:(?:https?|file|mailto):|(?:artifact|local|skill|omp|agent|mcp|history|memory|rule|issue|pr|proc|xd|vault|security|conflict):\/\/)[^\s<>"'`)\]}]+/g;
const PATH_RE = /(?:~\/|\.{1,2}\/|\/)?(?:[\w@.+-]+\/)*[\w@+-][\w@.+-]*\.[A-Za-z0-9]{1,10}(?::\d+(?:[:-]\d+)?)?|(?:~\/|\/)(?:[\w@.+-]+\/)*[\w@.+-]+/g;

const paths = new PathResolution();

export function splitLine(candidate: string): { file: string; line?: number; col?: number } {
	const m = /^(.*?)(?::(\d+)(?:[:-](\d+))?)?(?:#L(\d+))?$/.exec(candidate);
	if (!m) return { file: candidate };
	const line = m[2] ?? m[4];
	return { file: m[1], line: line ? Number(line) : undefined, col: m[3] && candidate.includes(`:${m[2]}:`) ? Number(m[3]) : undefined };
}

function trimToken(token: string): string {
	return token.replace(/[.,;:!?]+$/, "");
}

/** Split rendered text at clickable URL and file boundaries, without resolving paths. */
export function wrapTextLinks(root: HTMLElement | DocumentFragment, exclude?: string): void {
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | (exclude ? NodeFilter.SHOW_ELEMENT : 0), {
		acceptNode(node) {
			if (node instanceof Element) return exclude && node.matches(exclude) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
			const parent = node.parentElement;
			if (!parent || parent.closest("a, .file-link, .ext-link, .maybe-path, button, vscode-button, vscode-checkbox, vscode-radio, vscode-textfield, vscode-textarea, vscode-single-select, .diff, .no-link")) return NodeFilter.FILTER_REJECT;
			return /[./:]/.test(node.nodeValue ?? "") ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
		},
	});
	const nodes: Text[] = [];
	while (walker.nextNode()) nodes.push(walker.currentNode as Text);
	// A prepared fragment contains only new content; limit broad scans of rendered elements.
	const count = root instanceof DocumentFragment ? nodes.length : Math.min(nodes.length, 600);
	for (let index = 0; index < count; index++) {
		const node = nodes[index];
		const text = node.nodeValue ?? "";
		const spans: Array<{ start: number; end: number; el: HTMLElement }> = [];
		URL_RE.lastIndex = 0;
		for (let m = URL_RE.exec(text); m; m = URL_RE.exec(text)) {
			const token = trimToken(m[0]);
			if (!supportedLinkKind(token)) continue;
			spans.push({ start: m.index, end: m.index + token.length, el: h("a", { class: "ext-link", role: "link", tabindex: "0", "data-url": token, title: token }, token) });
		}
		PATH_RE.lastIndex = 0;
		for (let m = PATH_RE.exec(text); m; m = PATH_RE.exec(text)) {
			const token = trimToken(m[0]);
			const start = m.index;
			if (spans.some(s => start < s.end && start + token.length > s.start)) continue;
			if (token.length < 3 || /^v?\d+(\.\d+)*$/.test(token) || token.startsWith("//")) continue;
			const { file } = splitLine(token);
			if (!file.includes("/") && !/\.[A-Za-z][A-Za-z0-9]{0,6}$/.test(file)) continue;
			spans.push({ start, end: start + token.length, el: h("span", { class: "maybe-path", "data-candidate": token }, token) });
		}
		if (!spans.length) continue;
		spans.sort((a, b) => a.start - b.start);
		const frag = document.createDocumentFragment();
		let last = 0;
		for (const s of spans) {
			frag.append(text.slice(last, s.start), s.el);
			last = s.end;
		}
		frag.append(text.slice(last));
		node.replaceWith(frag);
	}
}

/** Wraps URL-ish and path-ish tokens under `root`, then asks the extension which paths exist. */
export function linkify(root: HTMLElement | DocumentFragment, exclude?: string): void {
	wrapTextLinks(root, exclude);
	for (const code of linkElements(root, "code", exclude)) {
		if (code.closest("pre, a, .ext-link") || code.querySelector(".maybe-path, .ext-link")) continue;
		const t = (code.textContent ?? "").trim();
		if (t && t.length < 300 && !/\s/.test(t) && /[./]/.test(t)) {
			code.classList.add("maybe-path");
			code.dataset.candidate = t;
		}
	}
	resolvePending(root, exclude);
}

function* linkElements(root: ParentNode, selector: string, exclude?: string): Iterable<HTMLElement> {
	if (!exclude) { yield* root.querySelectorAll<HTMLElement>(selector); return; }
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, node => {
		const element = node as Element;
		if (element.matches(exclude)) return NodeFilter.FILTER_REJECT;
		return element.matches(selector) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
	});
	for (let node = walker.nextNode(); node; node = walker.nextNode()) yield node as HTMLElement;
}

function resolvePending(root: ParentNode, exclude?: string): void {
	const want: string[] = [];
	for (const el of linkElements(root, ".maybe-path", exclude)) {
		const { file } = splitLine(el.dataset.candidate ?? "");
		if (paths.cache.has(file)) apply(el, paths.cache.get(file) ?? null);
		else want.push(file);
	}
	for (const request of paths.request(want)) {
		post({ type: "resolvePaths", ...request });
	}
}

function apply(el: HTMLElement, abs: string | null): void {
	el.classList.remove("maybe-path");
	if (!abs) return;
	const { line, col } = splitLine(el.dataset.candidate ?? "");
	el.classList.add("file-link");
	el.setAttribute("role", "link");
	el.tabIndex = 0;
	el.dataset.path = abs;
	if (line) el.dataset.line = String(line);
	if (col) el.dataset.col = String(col);
	el.title = `${abs}${line ? `:${line}` : ""}`;
}

export function onPathsResolved(reqId: number, resolved: Record<string, string>): void {
	paths.resolve(reqId, resolved);
	resolvePending(document);
}

/** Global click routing for every link kind. */
export function installLinkHandler(): void {
	document.addEventListener("keydown", event => {
		if (event.key !== "Enter" || !(event.target instanceof HTMLElement)) return;
		const link = event.target.closest<HTMLElement>(".file-link, .ext-link");
		if (!link) return;
		event.preventDefault();
		link.click();
	});
	document.addEventListener("click", ev => {
		const target = ev.target as HTMLElement | null;
		const fileEl = target?.closest<HTMLElement>(".file-link");
		if (fileEl?.dataset.path) {
			ev.preventDefault();
			post({ type: "openFile", path: fileEl.dataset.path, line: fileEl.dataset.line ? Number(fileEl.dataset.line) : undefined, column: fileEl.dataset.col ? Number(fileEl.dataset.col) : undefined });
			return;
		}
		const urlEl = target?.closest<HTMLElement>(".ext-link");
		if (urlEl?.dataset.url && supportedLinkKind(urlEl.dataset.url)) {
			ev.preventDefault();
			post({ type: "openLink", url: urlEl.dataset.url });
		}
	});
}

export function fileLink(rawPath: string, label: string, line?: number): HTMLElement {
	const el = h("a", { class: "file-link", role: "link", tabindex: "0", "data-path": rawPath, title: rawPath }, label);
	if (line) el.dataset.line = String(line);
	return el;
}
