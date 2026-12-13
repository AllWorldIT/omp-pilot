// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { Marked, type MarkedExtension, type Tokens } from "marked";
import { supportedLinkKind } from "../../../shared/link-kind";
import { OrderedDiagnostics, sameReceived as sameValue, type DiagnosticHistory } from "../../../shared/tool-result";
import { projectServerTool, readableFields } from "../../../shared/transcript-presentation";
import { hasAnsi, renderAnsi } from "../../ansi";
import { cardIcon, copyButton, escapeHtml, h, icon, rec, str } from "../../dom";
import { highlight, languageFor, renderSourceCode } from "../../highlight";
import { linkify, matchUncCitation } from "../../links";
import { showImagePreview, zoomImage } from "../image-preview";
import { findTextRuns } from "./find-text";
import { receivedDataText, retainedThinkingSummaryLines, updateOwnedText } from "./received-text";
import { renderThinkingSummary } from "./thinking-summary";

function remoteImageConsent(src: string, alt: string, label?: HTMLElement): HTMLButtonElement {
	const load = document.createElement("button");
	load.type = "button";
	load.className = "md-img-load";
	load.dataset.src = src;
	load.dataset.alt = alt;
	if (label) load.append(...label.childNodes);
	else load.textContent = `Load image from ${src}`;
	return load;
}

export function bashCommand(command: string): HTMLElement {
	const source = h("code", { class: "bash-command no-link hljs" });
	renderSourceCode(source, command, "bash-command");
	return source;
}

export function toolSourceBlock(source: HTMLElement, label: string, copyTitle: string): HTMLDivElement {
	return h("div", { class: "codeblock tool-source no-link" },
		h("div", { class: "code-head" }, h("span", {}, label), copyButton(() => source.textContent ?? "", copyTitle)),
		h("pre", {}, source));
}

function markdownCode(token: Tokens.Code, color: boolean): string {
	const lang = (token.lang ?? "").split(/\s/)[0];
	const highlighted = color ? highlight(token.text, lang ? languageFor(lang) : undefined) : undefined;
	return `<div class="codeblock" data-lang="${escapeHtml(lang)}"><div class="code-head"><span>${escapeHtml(lang || "text")}</span><span class="code-actions"></span></div><pre><code class="hljs">${highlighted ?? escapeHtml(token.text)}</code></pre></div>`;
}

const markdownPresentation: MarkedExtension = {
	gfm: true,
	breaks: false,
	extensions: [{
		name: "uncCitation",
		level: "inline",
		tokenizer(source, tokens) {
			// Preserve plain UNC text before Marked interprets its leading pair as an escape.
			const raw = matchUncCitation(source);
			if (!raw || this.lexer.state.inLink || this.lexer.state.inRawBlock || tokens.at(-1)?.raw.endsWith("\\")) return;
			return { type: "uncCitation", raw };
		},
		renderer(token) { return escapeHtml(token.raw); },
	}],
	renderer: {
		html(token: Tokens.HTML | Tokens.Tag) {
			return escapeHtml(token.text);
		},
		hr() {
			return '<div class="divider divider-section" role="separator" aria-label="Section break">Section break</div>';
		},
		link(token: Tokens.Link) {
			const text = this.parser.parseInline(token.tokens);
			const href = (token.href ?? "").trim();
			if (!supportedLinkKind(href)) return text;
			return `<a class="ext-link" role="link" tabindex="0" data-url="${escapeHtml(href)}" title="${escapeHtml(href)}">${text}</a>`;
		},
		image(token: Tokens.Image) {
			const href = (token.href ?? "").trim();
			// Parsing is also used by Find. Keep image URLs inert until mounting or explicit consent.
			if (/^data:image\/(?:png|jpeg|gif|webp);base64,[a-z\d+/]+={0,2}$/i.test(href)) return `<span class="md-image-source" data-src="${href}" data-alt="${escapeHtml(token.text)}"></span>`;
			const kind = supportedLinkKind(href);
			if (kind === "web") {
				const label = token.text ? `Load image “${token.text}” from ` : "Load image from ";
				return `<span class="md-image-source no-link" data-remote data-src="${escapeHtml(href)}" data-alt="${escapeHtml(token.text)}">${escapeHtml(label)}<span class="md-img-url">${escapeHtml(href)}</span></span>`;
			}
			if (!kind) return escapeHtml(token.text || href);
			return `<a class="ext-link" role="link" tabindex="0" data-url="${escapeHtml(href)}">${escapeHtml(token.text || href)}</a>`;
		},
		code(token: Tokens.Code) {
			return markdownCode(token, true);
		},
	},
};

const md = new Marked(markdownPresentation);
const searchMarkdown = new Marked(markdownPresentation, { renderer: { code: token => markdownCode(token, false) } });

function setMarkdown(el: HTMLElement, text: string, parser = md): void {
	try {
		el.innerHTML = parser.parse(text, { async: false });
	} catch {
		el.replaceChildren(h("pre", {}, text));
	}
}

/** Keep the independent image control before its surrounding link in both text and DOM order. */
function moveLinkedImage(root: HTMLElement, source: HTMLElement): HTMLAnchorElement | null {
	const link = source.closest<HTMLAnchorElement>("a.ext-link");
	if (!link || !root.contains(link)) return null;
	link.before(source);
	return link;
}

let searchDocument: Document | undefined;

/** Use the rendered text boundaries without mounting controls, highlighting code or resolving links. */
export function markdownSearchText(text: string): string {
	if (!text) return "";
	const root = (searchDocument ??= document.implementation.createHTMLDocument()).createElement("div");
	setMarkdown(root, text, searchMarkdown);
	for (const source of root.querySelectorAll<HTMLElement>(".md-image-source")) moveLinkedImage(root, source);
	const parts: string[] = [];
	// Marked emits separator newlines outside its blocks; they aren't separate searchable runs.
	for (const { text: run } of findTextRuns(root)) if (/[^\r\n]/.test(run)) parts.push(run);
	return parts.join("\n");
}

export function renderMarkdownInto(el: HTMLElement, text: string): void {
	const doc = el.ownerDocument;
	const active = doc.activeElement;
	const focusedBlock = active?.matches(".code-actions > .icon-btn") && el.contains(active) ? active.closest<HTMLElement>(".codeblock") : null;
	let focusedIndex = -1;
	if (focusedBlock) for (const [index, block] of el.querySelectorAll(".codeblock").entries()) {
		if (block === focusedBlock) { focusedIndex = index; break; }
	}
	setMarkdown(el, text);
	for (const source of el.querySelectorAll<HTMLElement>(".md-image-source")) {
		const src = source.dataset.src!;
		const alt = source.dataset.alt ?? "";
		const link = moveLinkedImage(el, source);
		const control = source.hasAttribute("data-remote") ? remoteImageConsent(src, alt, source) : zoomImage(src, alt, "md-img");
		source.replaceWith(control);
		if (link && !link.textContent?.trim() && !link.querySelector(".md-image-source")) {
			link.setAttribute("aria-label", alt.trim() ? `Open link for ${alt}` : "Open image link");
			link.append(icon("link"));
		}
	}
	for (const [index, block] of el.querySelectorAll<HTMLElement>(".codeblock").entries()) {
		const code = block.querySelector("code");
		const copy = copyButton(() => code?.textContent ?? "", "Copy code");
		block.querySelector(".code-actions")?.append(copy);
		// A prose delta can rebuild the markup without changing this fence.
		if (index === focusedIndex && doc.activeElement === doc.body && focusedBlock?.dataset.lang === block.dataset.lang
			&& focusedBlock?.querySelector("code")?.textContent === code?.textContent) {
			// Elements reflects tabIndex on its first update; make the host focusable before another snapshot arrives.
			copy.setAttribute("tabindex", "0");
			copy.focus({ preventScroll: true });
		}
	}
}

export function renderText(el: HTMLElement, text: string): void {
	if (hasAnsi(text)) { el.replaceChildren(); renderAnsi(text, el); }
	else el.textContent = text;
}


const evidenceValues = new WeakMap<HTMLElement, { value: unknown; render: () => void }>();

export function updateEvidence(details: HTMLDetailsElement, value: unknown): void {
	const previous = evidenceValues.get(details);
	if (previous && sameValue(previous.value, value)) return;
	const body = details.querySelector<HTMLElement>(":scope > pre")!;
	let text: string | undefined;
	const render = () => {
		text ??= receivedDataText(value);
		if (body.textContent !== text) body.textContent = text;
	};
	if (!previous) {
		details.addEventListener("toggle", () => {
			if (details.open) evidenceValues.get(details)?.render();
		});
		details.append(copyButton(() => receivedDataText(evidenceValues.get(details)?.value), typeof value === "string" ? "Copy exact received text" : "Copy structured evidence (JSON)"));
	}
	evidenceValues.set(details, { value, render });
	if (details.open) render();
	else if (previous) body.textContent = "";
}

interface OrderedDiagnosticProjection {
	end: Text;
	nodes: Map<number, HTMLSpanElement>;
}

interface DiagnosticEvidence {
	body: HTMLElement;
	value?: DiagnosticHistory;
	rendered?: DiagnosticHistory;
	ordered?: OrderedDiagnosticProjection;
}

const diagnosticEvidence = new WeakMap<HTMLDetailsElement, DiagnosticEvidence>();

function appendDiagnosticEntries(projection: OrderedDiagnosticProjection, entries: Iterable<readonly [number, Record<string, unknown>]>, linkEntries: boolean): void {
	const fragment = document.createDocumentFragment();
	for (const [ordinal, entry] of entries) {
		const json = JSON.stringify(entry, null, 2) ?? "null";
		// Commas are separate so edits never change text in a retained entry.
		if (projection.nodes.size) fragment.append(",");
		const node = h("span", {}, `\n  ${json.replaceAll("\n", "\n  ")}`);
		fragment.append(node);
		projection.nodes.set(ordinal, node);
	}
	if (linkEntries) linkify(fragment);
	projection.end.before(fragment);
}

function renderPriorDiagnostics(details: HTMLDetailsElement, evidence: DiagnosticEvidence, links: boolean): void {
	const { body, value, rendered } = evidence;
	if (!details.open || value === undefined) {
		if (rendered !== undefined) body.replaceChildren();
		evidence.rendered = evidence.ordered = undefined;
		return;
	}
	if (value === rendered) return;
	const linkEntries = links && !details.closest(".no-link");
	if (value instanceof OrderedDiagnostics) {
		let projection = evidence.ordered;
		const delta = rendered instanceof OrderedDiagnostics ? value.updatesFrom(rendered) : undefined;
		if (projection && delta) {
			for (const ordinal of delta.removed) {
				const node = projection.nodes.get(ordinal)!;
				if (node.nextSibling !== projection.end) node.nextSibling!.remove();
				else if (node.previousSibling !== body.firstChild) node.previousSibling!.remove();
				node.remove();
				projection.nodes.delete(ordinal);
			}
			if (delta.appended.length) appendDiagnosticEntries(projection, delta.appended, linkEntries);
		} else {
			projection = { end: document.createTextNode(""), nodes: new Map() };
			const fragment = document.createDocumentFragment();
			fragment.append("[", projection.end);
			appendDiagnosticEntries(projection, value.entries(), linkEntries);
			body.replaceChildren(fragment);
		}
		const closing = value.length ? "\n]" : "]";
		if (projection.end.data !== closing) projection.end.data = closing;
		evidence.ordered = projection;
	} else {
		// Wire snapshots are already arrays and have no live ordinals.
		body.textContent = receivedDataText(value);
		if (linkEntries) linkify(body);
		evidence.ordered = undefined;
	}
	evidence.rendered = value;
}

/** Draw an open prior-diagnostic disclosure from the ordered store's deltas. */
export function updatePriorDiagnostics(details: HTMLDetailsElement, value: DiagnosticHistory | undefined, links = false): void {
	let evidence = diagnosticEvidence.get(details);
	if (!evidence) {
		const state: DiagnosticEvidence = { body: details.querySelector<HTMLElement>(":scope > pre")!, value };
		diagnosticEvidence.set(details, state);
		details.addEventListener("toggle", () => renderPriorDiagnostics(details, state, links));
		details.append(copyButton(() => details.open && state.value === state.rendered ? state.body.textContent ?? "" : receivedDataText(state.value), "Copy structured evidence (JSON)"));
		evidence = state;
	} else evidence.value = value;
	renderPriorDiagnostics(details, evidence, links);
}

function evidenceMatches(value: unknown, query: string): boolean {
	const match = (text: string) => query === query.toLowerCase() ? text.toLowerCase().includes(query) : text.includes(query);
	if (typeof value === "string") return match(value);
	if (!value || typeof value !== "object") return match(String(value));
	return Object.entries(value).some(([key, item]) => match(key) || evidenceMatches(item, query));
}

export function updateBlockEvidence(host: HTMLElement, block: Record<string, unknown>, excluded: readonly string[]): void {
	const additional = readableFields(block, excluded);
	let evidence = host.querySelector<HTMLDetailsElement>(":scope > .block-evidence");
	if (!evidence && Object.keys(additional).length) {
		evidence = h("details", { class: "block-evidence" }, h("summary", {}, "Additional block evidence"), h("pre", { class: "out" }));
		host.append(evidence);
	}
	if (evidence) {
		evidence.classList.toggle("hidden", !Object.keys(additional).length);
		updateEvidence(evidence, additional);
	}
}
type ContentMode = "text" | "markdown" | "task-history" | "sent";

/** Project only the useful text displayed by renderContentInto, not its raw evidence. */
export function appendContentSearchText(parts: string[], content: unknown, mode: ContentMode = "text"): void {
	const project = mode === "markdown" ? markdownSearchText : undefined;
	if (typeof content === "string") {
		parts.push(project ? project(content) : content);
		return;
	}
	for (const raw of Array.isArray(content) ? content : [content]) {
		const block = rec(raw);
		if (block?.type === "text") {
			const text = str(block.text);
			parts.push(project ? project(text) : text);
		} else if (mode === "task-history" && block?.type === "thinking" && block.summary === true) {
			parts.push(...retainedThinkingSummaryLines(str(block.thinking)));
		}
	}
}

const contentValues = new WeakMap<HTMLElement, { raw: unknown; mode: ContentMode; error: boolean }>();

/** Received blocks are data, never executable renderer code. Remote media requires consent. */
export function renderContentInto(host: HTMLElement, content: unknown, mode: ContentMode = "text", error = false): void {
	const markdown = mode === "markdown";
	const blocks = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : content === undefined ? [] : [content];
	blocks.forEach((raw, index) => {
		const block = rec(raw);
		const kind = str(block?.type) || "structured";
		let child = host.children[index] as HTMLElement | undefined;
		if (mode === "task-history" && kind === "thinking" && block?.summary === true) {
			const summary = renderThinkingSummary(child, block);
			if (!child) host.append(summary);
			return;
		}
		if (!child || child.dataset.kind !== kind || !child.classList.contains("content-block")) {
			child?.remove();
			child = h("div", { class: "content-block", "data-kind": kind });
			host.insertBefore(child, host.children[index] ?? null);
		}
		if (kind === "redactedThinking" || kind === "fallback") { child.hidden = true; return; }
		const previous = contentValues.get(child);
		if (previous && previous.mode === mode && previous.error === error && sameValue(previous.raw, raw)) return;
		contentValues.set(child, { raw, mode, error });
		if (kind === "text") {
			const text = str(block?.text);
			child.dataset.output = text;
			let body = child.querySelector<HTMLElement>(markdown ? ":scope > .md" : ":scope > .out");
			if (!body) {
				body = markdown ? h("div", { class: "md" }) : h("pre", { class: "out" });
				const target = child;
				const copy = copyButton(() => target.dataset.output ?? "", "Copy raw output");
				const evidence = child.querySelector<HTMLDetailsElement>(":scope > .block-evidence");
				child.replaceChildren(body, markdown ? h("div", { class: "block-source-actions" }, copy) : copy);
				if (evidence) child.append(evidence);
			}
			if (markdown) renderMarkdownInto(body, text);
			else {
				// Fresh output has no reader scroll position to preserve.
				const top = previous ? body.scrollTop : 0;
				const left = previous ? body.scrollLeft : 0;
				body.classList.toggle("error", error);
				renderText(body, text);
				if (previous) { body.scrollTop = top; body.scrollLeft = left; }
			}
			if (block) updateBlockEvidence(child, block, ["type", "text", "phase", "channel"]);
		} else if (kind === "image") {
			const mime = str(block?.mimeType);
			const data = str(block?.data);
			const source = str(block?.url) || str(rec(block?.source)?.url);
			const alt = str(block?.alt) || (mode === "sent" ? "Sent image" : "Received image");
			if (data && /^image\/(?:png|jpeg|gif|webp)$/i.test(mime) && /^[a-z\d+/\s]*={0,2}$/i.test(data)) child.replaceChildren(zoomImage(`data:${mime};base64,${data}`, alt, "md-img"));
			else if (supportedLinkKind(source) === "web") child.replaceChildren(remoteImageConsent(source, alt));
			else {
				const evidence = h("details", {}, h("summary", {}, "Image bytes unavailable or unsupported media type — raw evidence"), h("pre", { class: "out" }));
				child.replaceChildren(evidence);
				updateEvidence(evidence, raw);
			}
		} else if (kind === "anthropicServerTool") {
			const projected = projectServerTool(raw)!;
			let evidence = child.querySelector<HTMLDetailsElement>(":scope > details");
			if (!evidence) {
				evidence = h("details", { class: "server-tool-evidence no-link" }, h("summary", {}, cardIcon("tool"), h("span", { class: "server-tool-label" })), h("pre", { class: "out" }));
				child.replaceChildren(evidence);
			}
			updateOwnedText(evidence.querySelector<HTMLElement>(".server-tool-label")!, projected.label);
			updateEvidence(evidence, projected.evidence);
			let copies = evidence.querySelector<HTMLElement>(":scope > .server-text-copies");
			if (!copies) { copies = h("div", { class: "server-text-copies" }); evidence.append(copies); }
			copies.replaceChildren();
			const addCopies = (value: unknown, path: string): void => {
				if (typeof value === "string") copies!.append(copyButton(() => value, `Copy exact received text (${path})`));
				else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) addCopies(item, path ? `${path}.${key}` : key);
			};
			addCopies(projected.evidence, "");
		} else {
			const evidence = child.querySelector<HTMLDetailsElement>("details") ?? h("details", { class: "inert-content-evidence" }, h("summary", {}, cardIcon("inbox"), `Additional output (${kind})`), h("pre", { class: "out" }));
			if (!evidence.isConnected) child.replaceChildren(evidence);
			updateEvidence(evidence, raw);
		}
		if (kind !== "anthropicServerTool") linkify(child);
	});
	while (host.children.length > blocks.length) host.lastElementChild?.remove();
}

function prepareMatchingEvidence(details: HTMLDetailsElement, query: string, filter?: (details: HTMLDetailsElement) => boolean): void {
	if (filter?.(details) === false || details.closest(".hidden, [hidden]")) return;
	const evidence = evidenceValues.get(details);
	if (evidence && evidenceMatches(evidence.value, query)) evidence.render();
}

export function prepareEvidenceSearch(transcript: HTMLElement, query: string, filter?: (details: HTMLDetailsElement) => boolean): void {
	if (transcript instanceof HTMLDetailsElement) prepareMatchingEvidence(transcript, query, filter);
	for (const details of transcript.querySelectorAll<HTMLDetailsElement>("details")) prepareMatchingEvidence(details, query, filter);
}

export function bindImageInteractions(): void {
	document.addEventListener("click", event => {
		if (!(event.target instanceof Element)) return;
		const load = event.target.closest<HTMLButtonElement>("button.md-img-load");
		if (load) {
			const { src, alt } = load.dataset;
			if (!src || supportedLinkKind(src) !== "web") return;
			const zoom = zoomImage(src, alt ?? "", "md-img");
			load.replaceWith(zoom);
			zoom.focus();
			return;
		}
		const opener = event.target.closest<HTMLButtonElement>("button.image-zoom");
		if (opener) showImagePreview(opener);
	});
}

export function outputBlock(text: string, error = false): HTMLElement {
	const pre = h("pre", { class: `out${error ? " error" : ""}` });
	renderText(pre, text);
	return h("div", { class: "out-wrap" }, pre, copyButton(() => text, "Copy raw output"));
}
