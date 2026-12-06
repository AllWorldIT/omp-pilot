// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Renders structured diffs (from the extension's line diff, or omp's own diff rows).
import type { DiffLine, FileDiff } from "../../../shared/diff";
import { h } from "../../dom";
import { highlight } from "../../highlight";

const INITIAL_LINES = 80;

interface PendingDiff {
	control: HTMLElement;
	text(): string;
	expand(reveal?: boolean): boolean;
}

const diffExpansion = new WeakMap<HTMLElement, PendingDiff | true>();

export function isDiffExpanded(pane: HTMLElement): boolean {
	return diffExpansion.get(pane) === true;
}

export function restoreDiffExpansion(pane: HTMLElement): void {
	const pending = diffExpansion.get(pane);
	if (pending && pending !== true) pending.expand();
}

/** Expose only the code and omission labels still behind the Show more control. */
export function pendingDiffSearch(control: HTMLElement): { text: string; expand(): void } | undefined {
	if (!control.matches(".show-more") || !control.parentElement?.matches(".diff")) return;
	const pending = diffExpansion.get(control.parentElement);
	if (pending && pending !== true && pending.control === control) return { text: pending.text(), expand: pending.expand };
}


function gapLabel(count: number | null): string {
	return count === null ? "⋯ Lines omitted" : `⋯ ${count} unchanged line${count === 1 ? "" : "s"}`;
}

export function diffSearchText(diff: FileDiff, limit = 0): string {
	const lines: string[] = [];
	const append = (text: string) => {
		if (limit > 0) limit--;
		else lines.push(text);
	};
	for (const hunk of diff.hunks) {
		if (hunk.skipped !== 0) append(gapLabel(hunk.skipped));
		for (const line of hunk.lines) append(line.s || " ");
	}
	if (diff.trailing !== 0) append(gapLabel(diff.trailing));
	if (!diff.hunks.length) append("No textual changes");
	return lines.join("\n");
}


/** Character range [start, end) that differs between a and b, or null when the whole line changed. */
function changedSpan(a: string, b: string): [number, number, number, number] | null {
	let p = 0;
	while (p < a.length && p < b.length && a[p] === b[p]) p++;
	let s = 0;
	while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
	const aMid = a.length - p - s;
	const bMid = b.length - p - s;
	if (p + s < 3 || aMid > a.length * 0.8 || bMid > b.length * 0.8) return null;
	return [p, a.length - s, p, b.length - s];
}

function textCell(text: string, span: [number, number] | undefined, language: string | undefined): HTMLElement {
	const tx = h("span", { class: "tx" });
	if (span && span[0] < span[1]) {
		tx.append(text.slice(0, span[0]), h("mark", { class: "wd" }, text.slice(span[0], span[1])), text.slice(span[1]));
		return tx;
	}
	const html = highlight(text, language);
	if (html) tx.innerHTML = html || " ";
	else tx.textContent = text || " ";
	return tx;
}

/** Pair a visible row with its corresponding remove/add, even across the initial cap. */
function pairedSpans(lines: DiffLine[]): (index: number) => [number, number] | undefined {
	let removed = 0;
	let added = 0;
	let end = 0;
	return index => {
		const line = lines[index];
		if (line.t === " ") return;
		if (index >= end) {
			removed = index;
			added = index;
			while (lines[added]?.t === "-") added++;
			end = added;
			while (lines[end]?.t === "+") end++;
		}
		const pair = line.t === "-" ? index - removed : index - added;
		if (removed + pair >= added || added + pair >= end) return;
		const span = changedSpan(lines[removed + pair].s, lines[added + pair].s);
		if (span) return line.t === "-" ? [span[0], span[1]] : [span[2], span[3]];
	};
}

export interface DiffViewOptions {
	/** Open the file at a new-file line number. */
	onLine?: (line: number) => void;
	maxInitialLines?: number;
	onExpand?: () => void;
	/** highlight.js language id for per-line syntax colors. */
	language?: string;
}

export function renderFileDiff(diff: FileDiff, opts: DiffViewOptions = {}): HTMLElement {
	const box = h("div", { class: "diff" });
	const { onLine } = opts;
	const lineRow = (l: DiffLine, span: [number, number] | undefined) => {
		const cls = l.t === "+" ? "add" : l.t === "-" ? "del" : "ctx";
		const n = l.n;
		let gutter: HTMLElement;
		if (onLine && n) {
			// Use a native button: the line number is interactive, not the selectable code.
			const open = document.createElement("button");
			open.type = "button";
			open.className = "ln diff-open-line";
			open.textContent = String(n);
			open.title = `Open at line ${n}`;
			open.setAttribute("aria-label", open.title);
			open.addEventListener("click", () => onLine(n));
			gutter = open;
		} else gutter = h("span", { class: "ln" }, n ? String(n) : "");
		return h(
			"div",
			{ class: `dl ${cls}` },
			h("span", { class: "ln" }, l.o ? String(l.o) : ""),
			gutter,
			h("span", { class: "sg" }, l.t === " " ? "" : l.t === "-" ? "−" : "+"),
			textCell(l.s, span, opts.language),
		);
	};
	const gapRow = (count: number | null) => h("div", { class: "gap" }, gapLabel(count));
	function* rows(): Generator<HTMLElement> {
		for (const hunk of diff.hunks) {
			if (hunk.skipped !== 0) yield gapRow(hunk.skipped);
			const span = pairedSpans(hunk.lines);
			for (let i = 0; i < hunk.lines.length; i++) yield lineRow(hunk.lines[i], span(i));
		}
		if (diff.trailing !== 0) yield gapRow(diff.trailing);
	}
	const total = diff.hunks.reduce((count, hunk) => count + Number(hunk.skipped !== 0) + hunk.lines.length, Number(diff.trailing !== 0));
	const limit = Math.min(total, Math.max(0, opts.maxInitialLines ?? INITIAL_LINES));
	const pending = rows();
	for (let i = 0; i < limit; i++) {
		const row = pending.next();
		if (!row.done) box.append(row.value);
	}
	if (total > limit) {
		const more = h("button", { class: "show-more", type: "button" }, `Show ${total - limit} more lines`);
		const expand = (reveal = false): boolean => {
			if (isDiffExpanded(box)) return false;
			const rest = document.createDocumentFragment();
			for (const row of pending) rest.append(row);
			const first = reveal ? rest.querySelector(".dl") ?? rest.firstElementChild : null;
			more.replaceWith(rest);
			diffExpansion.set(box, true);
			if (reveal) {
				box.tabIndex = -1;
				box.focus({ preventScroll: true });
				first?.scrollIntoView({ block: "nearest", inline: "nearest" });
			}
			return true;
		};
		diffExpansion.set(box, { control: more, text: () => diffSearchText(diff, limit), expand });
		// Elements emulates keyboard clicks. Handle the trusted key before that emulation
		// so a replay .click() expands without treating it as the user's reading position.
		more.addEventListener("keydown", e => {
			if (!e.isTrusted || (e.key !== "Enter" && e.key !== " ") || box.ownerDocument.activeElement !== more) return;
			e.preventDefault();
			e.stopImmediatePropagation();
			if (expand(true)) opts.onExpand?.();
		}, { capture: true });
		more.addEventListener("click", e => {
			if (expand(e.isTrusted && box.ownerDocument.activeElement === more)) opts.onExpand?.();
		});
		box.append(more);
	}
	if (!diff.hunks.length) box.append(h("div", { class: "gap" }, "No textual changes"));
	return box;
}
