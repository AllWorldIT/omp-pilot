// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { sameReceived } from "../../../shared/tool-result";
import { readableFields } from "../../../shared/transcript-presentation";
import { copyButton, h, str } from "../../dom";
import { retainedThinkingSummaryLines, updateOwnedText } from "./received-text";
import { formatToolDuration } from "./tool-duration";

interface RawEvidence {
	value: Record<string, unknown>;
	text?: string;
	body: HTMLPreElement;
	copy: HTMLElement;
}

interface ThinkingSummaryView {
	source: string;
	lines: string[];
	open?: boolean;
	hintDuration?: string;
	evidence?: RawEvidence;
}

const views = new WeakMap<HTMLElement, ThinkingSummaryView>();
const blockFields = ["type", "thinking", "summary"] as const;
const opaqueEvidenceKey = /^(?:(?:text|thinking|thought)?signature|encrypted_?content)$/i;

function evidenceText(evidence: RawEvidence): string {
	return evidence.text ??= JSON.stringify(evidence.value, (key, value: unknown) => opaqueEvidenceKey.test(key) ? undefined : value, 2) ?? "";
}

function paintEvidence(evidence: RawEvidence | undefined): void {
	if (!evidence) return;
	const text = evidenceText(evidence);
	if (evidence.body.textContent !== text) evidence.body.textContent = text;
}

function updateMetadata(details: HTMLDetailsElement, view: ThinkingSummaryView, duration: string | undefined, extra: Record<string, unknown> | undefined): void {
	let metadata = details.querySelector<HTMLElement>(":scope > .thinking-summary-metadata");
	if (duration === undefined && !extra) {
		metadata?.remove();
		view.evidence = undefined;
		return;
	}
	if (!metadata) {
		metadata = h("div", { class: "thinking-summary-metadata" });
		details.append(metadata);
	}
	let fact = metadata.querySelector<HTMLElement>(".thinking-summary-duration");
	if (duration === undefined) fact?.remove();
	else if (fact) updateOwnedText(fact.querySelector<HTMLElement>(".thinking-summary-fact-value")!, duration);
	else {
		fact = h("div", { class: "thinking-summary-duration" }, "Duration · ", h("span", { class: "thinking-summary-fact-value" }, duration));
		metadata.prepend(fact);
	}
	const evidence = view.evidence;
	if (!extra) {
		evidence?.body.remove();
		evidence?.copy.remove();
		view.evidence = undefined;
	} else if (!evidence) {
		const body = h("pre", { class: "out" });
		const copy = copyButton(() => evidenceText(view.evidence!), "Copy structured evidence (JSON)");
		view.evidence = { value: extra, body, copy };
		metadata.append(body, copy);
	} else if (!sameReceived(evidence.value, extra)) {
		evidence.value = extra;
		evidence.text = undefined;
		if (!details.open) evidence.body.textContent = "";
	}
	if (details.open) paintEvidence(view.evidence);
}

function updateSearchableText(element: HTMLElement, value: string): void {
	if (element.textContent === value) return;
	// Find may have split the text into text nodes and marks. Do not retain stale marks on a changed line.
	if (element.childNodes.length === 1 && element.firstChild instanceof Text) updateOwnedText(element, value);
	else element.textContent = value;
}

function updateLines(root: HTMLElement, heading: HTMLElement, lines: string[], previous: string[]): void {
	updateSearchableText(heading.querySelector<HTMLElement>(".thinking-summary-headline")!, lines[0]);
	let next = heading.nextElementSibling as HTMLElement | null;
	for (let i = 1; i < lines.length; i++) {
		if (i < previous.length) {
			if (lines[i] !== previous[i]) updateSearchableText(next!, lines[i]);
			next = next!.nextElementSibling as HTMLElement | null;
		} else root.insertBefore(h("div", { class: "thinking-summary-line" }, lines[i]), next);
	}
	for (let i = lines.length; i < previous.length; i++) {
		const stale = next!;
		next = stale.nextElementSibling as HTMLElement | null;
		stale.remove();
	}
}

/** Project an explicitly marked thinking block, replacing its mounted view when necessary. */
export function renderThinkingSummary(current: HTMLElement | undefined, block: Record<string, unknown>): HTMLElement {
	const focused = current !== undefined && current.firstElementChild === current.ownerDocument.activeElement;
	const root = projectThinkingSummary(current, block);
	if (current && root !== current) {
		current.replaceWith(root);
		const doc = current.ownerDocument;
		if (focused && doc.activeElement === doc.body && !root.hidden) (root.firstElementChild as HTMLElement).focus({ preventScroll: true });
	}
	return root;
}

function projectThinkingSummary(current: HTMLElement | undefined, block: Record<string, unknown>): HTMLElement {
	const previous = current && views.get(current);
	const view = previous ?? { source: "", lines: [] };
	const source = str(block.thinking);
	const lines = view.source === source ? view.lines : retainedThinkingSummaryLines(source);
	let root = current;
	if (!lines.length) {
		// Reserve only the block's position, so a later headline does not replace its neighbor.
		if (!previous || !root?.hidden) {
			if (root instanceof HTMLDetailsElement) view.open = root.open;
			root = h("span", { "data-kind": "thinking", hidden: true });
			views.set(root, view);
		}
		view.source = source;
		view.lines = lines;
		view.evidence = undefined;
		return root!;
	}
	const rawDuration = block.duration;
	const duration = typeof rawDuration === "number" && Number.isFinite(rawDuration) && rawDuration >= 0
		? rawDuration < 1_000 ? `${rawDuration}ms`
			: rawDuration < 60_000 ? `${rawDuration / 1_000}s` : formatToolDuration(rawDuration)
		: undefined;
	const fields = readableFields(block, blockFields);
	if (duration !== undefined) delete fields.duration;
	for (const key of Object.keys(fields)) if (opaqueEvidenceKey.test(key)) delete fields[key];
	const extra = Object.keys(fields).length ? fields : undefined;
	const disclose = lines.length > 1 || extra !== undefined;
	if (!previous || !root || root.hidden || (root instanceof HTMLDetailsElement) !== disclose) {
		const oldHeading = previous && root?.firstElementChild;
		if (previous && root instanceof HTMLDetailsElement) view.open = root.open;
		const heading = h(disclose ? "summary" : "div", { class: "thinking-summary-heading" });
		if (oldHeading) heading.append(...oldHeading.childNodes);
		else heading.append(h("span", { class: "thinking-summary-prefix" }, "Thinking · "), h("span", { class: "thinking-summary-headline" }));
		root = h(disclose ? "details" : "div", { class: "thinking thinking-summary", "data-kind": "thinking" }, heading);
		views.set(root, view);
		view.evidence = undefined;
		if (root instanceof HTMLDetailsElement) {
			const details = root;
			if (view.open) details.open = true;
			details.addEventListener("toggle", () => { if (details.open) paintEvidence(view.evidence); });
		}
		updateLines(root, heading, lines, []);
	} else if (view.lines !== lines) updateLines(root, root.firstElementChild as HTMLElement, lines, view.lines);
	const hintDuration = disclose ? undefined : duration;
	if (root !== current || hintDuration !== view.hintDuration) {
		const heading = root.firstElementChild as HTMLElement;
		if (hintDuration !== undefined) {
			heading.title = `Reported duration: ${hintDuration}`;
			heading.tabIndex = 0;
		} else {
			heading.removeAttribute("title");
			heading.removeAttribute("tabindex");
		}
		view.hintDuration = hintDuration;
	}
	view.source = source;
	view.lines = lines;
	if (root instanceof HTMLDetailsElement) updateMetadata(root, view, duration, extra);
	return root;
}
