// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Turns URLs, omp internal URLs and existing file paths in rendered text into clickable links.
import { supportedLinkKind } from "../shared/link-kind";
import { h, post } from "./dom";
import { PathResolution } from "./path-resolution";

const URL_RE = /\b(?:(?:https?|file|mailto):|(?:artifact|local|skill|omp|agent|mcp|history|memory|rule|issue|pr|proc|xd|vault|security|conflict):\/\/)[^\s<>"'`)\]}]+/g;
const UNC_PATH = /\\\\[\w+-][\w.+-]*[\\/][\w@+$-][\w@.+$-]*(?:[\\/][\w@.+-]+)*/;
const ABSOLUTE_PATH = /(?:[A-Za-z]:[\\/]|~\/|\/)(?:[\w@.+-]+[\\/])*[\w@.+-]+/;
const RELATIVE_PATH = /(?:[\w@.+-]+[\\/])*[\w@+-][\w@.+-]*\.[A-Za-z0-9]{1,10}/;
const LOCATOR = /(?::\d+(?:[:-]\d+)?|#L\d+(?:-L?\d+)?)?/;
const PATH_RE = new RegExp(`(?:${UNC_PATH.source}|${ABSOLUTE_PATH.source}|${RELATIVE_PATH.source})${LOCATOR.source}`, "g");
const UNC_CITATION = new RegExp(`^${UNC_PATH.source}${LOCATOR.source}`);
const LINK_EXCLUSIONS = "a, .file-link, .ext-link, [data-candidate], button, vscode-button, vscode-checkbox, vscode-radio, vscode-textfield, vscode-textarea, vscode-single-select, .diff, .no-link";
const INLINE_CODE_EXCLUSIONS = `pre, ${LINK_EXCLUSIONS}`;

type CitationAttempt = { result?: string | null };

const paths = new PathResolution();
let pathScope: { sessionId: string; cwd: string } | undefined;
let retainedAttempts = new WeakMap<object, Map<string, CitationAttempt>>();
let elementAttempts = new WeakMap<HTMLElement, CitationAttempt>();
const rowOwners = new WeakMap<HTMLElement, object>();
const pendingAttempts = new Map<string, CitationAttempt>();
let currentOwner: object | undefined;

/** Use the retained row identity even while the renderer is creating detached content. */
export function withCitationScope<T>(owner: object, render: () => T): T {
	const previous = currentOwner;
	currentOwner = owner;
	try {
		const result = render();
		if (result instanceof HTMLElement) rowOwners.set(result, owner);
		return result;
	} finally {
		currentOwner = previous;
	}
}

export function setPathResolutionScope(sessionId: string, cwd: string): void {
	if (pathScope?.sessionId === sessionId && pathScope.cwd === cwd) return;
	pathScope = { sessionId, cwd };
	paths.reset();
	retainedAttempts = new WeakMap();
	elementAttempts = new WeakMap();
	pendingAttempts.clear();
	for (const el of document.querySelectorAll(".maybe-path")) el.classList.remove("maybe-path");
}

export function splitLine(candidate: string): { file: string; line?: number; col?: number } {
	const match = /^(.*?)(?::(\d+)(?::(\d+)|-\d+)?|#L(\d+)(?:-L?\d+)?)?$/.exec(candidate);
	return { file: match?.[1] ?? candidate, line: positivePosition(match?.[2] ?? match?.[4]), col: positivePosition(match?.[3]) };
}

function positivePosition(value?: string): number | undefined {
	const number = Number(value);
	return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

function trimToken(token: string): string {
	return token.replace(/[.,;:!?]+$/, "");
}

/** Recognize literal UNC prose before Markdown consumes the doubled backslash. */
export function matchUncCitation(source: string): string | undefined {
	const match = UNC_CITATION.exec(source);
	if (match) return trimToken(match[0]);
}

/** Split rendered text at clickable URL and file boundaries, without resolving paths. */
export function wrapTextLinks(root: HTMLElement | DocumentFragment, exclude?: string): void {
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | (exclude ? NodeFilter.SHOW_ELEMENT : 0), {
		acceptNode(node) {
			if (node instanceof Element) return exclude && node.matches(exclude) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
			const parent = node.parentElement;
			if (!parent || parent.closest(LINK_EXCLUSIONS)) return NodeFilter.FILTER_REJECT;
			return /[.\\/:]/.test(node.nodeValue ?? "") ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
		},
	});
	const nodes: Text[] = [];
	while (walker.nextNode()) nodes.push(walker.currentNode as Text);
	// A prepared fragment contains only new content; limit broad scans of rendered elements.
	const count = root instanceof DocumentFragment ? nodes.length : Math.min(nodes.length, 600);
	for (let index = 0; index < count; index++) {
		const node = nodes[index];
		const text = node.nodeValue ?? "";
		const parent = node.parentElement;
		// Inline code can delimit a Windows absolute target containing spaces, unlike prose.
		if (parent?.matches("code") && parent.childNodes.length === 1 && !parent.closest("pre") && text.length < 300 &&
			/^(?:[A-Za-z]:[\\/]|\\\\)[^\r\n]*\s/.test(text) && supportedLinkKind(text) === "path") {
			parent.classList.add("maybe-path");
			parent.dataset.candidate = text;
			continue;
		}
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
			if (!/[\\/]/.test(file) && !/\.[A-Za-z][A-Za-z0-9]{0,6}$/.test(file)) continue;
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
		if (code.closest(INLINE_CODE_EXCLUSIONS) || code.querySelector("[data-candidate], .ext-link")) continue;
		const text = (code.textContent ?? "").trim();
		if (text && text.length < 300 && !/\s/.test(text) && /[.\\/]/.test(text) && supportedLinkKind(text) === "path") {
			code.classList.add("maybe-path");
			code.dataset.candidate = text;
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

function resolvePending(root: HTMLElement | DocumentFragment, exclude?: string): void {
	const row = !currentOwner && root instanceof HTMLElement ? root.closest<HTMLElement>("[data-row-key]") : null;
	const owner = currentOwner ?? (row ? rowOwners.get(row) : undefined);
	let retained = owner ? retainedAttempts.get(owner) : undefined;
	const want: string[] = [];
	for (const el of linkElements(root, ".maybe-path", exclude)) {
		const candidate = el.dataset.candidate ?? "";
		let attempt = elementAttempts.get(el) ?? retained?.get(candidate);
		if (!attempt) {
			const { file } = splitLine(candidate);
			const absolute = paths.cache.get(file);
			if (absolute) {
				apply(el, absolute);
				continue;
			}
			attempt = pendingAttempts.get(file);
			if (!attempt) {
				attempt = {};
				pendingAttempts.set(file, attempt);
				want.push(file);
			}
			if (owner) {
				if (!retained) retainedAttempts.set(owner, retained = new Map());
				retained.set(candidate, attempt);
			}
		}
		if (attempt.result !== undefined) apply(el, attempt.result);
		else elementAttempts.set(el, attempt);
	}
	for (const request of paths.request(want, true)) {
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
	el.title = `${abs}${line ? `:${line}${col ? `:${col}` : ""}` : ""}`;
}

export function onPathsResolved(reqId: number, resolved: Record<string, string>): void {
	const batch = paths.resolve(reqId, resolved);
	if (!batch) return;
	for (const file of batch) {
		const attempt = pendingAttempts.get(file);
		if (attempt) attempt.result = paths.cache.get(file) ?? null;
		pendingAttempts.delete(file);
	}
	// An old row keeps its own result, even after a later citation rechecks the same path.
	for (const el of linkElements(document, ".maybe-path")) {
		const result = elementAttempts.get(el)?.result;
		if (result !== undefined) apply(el, result);
	}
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
