// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

export interface FindMatcher {
	count(text: string): number;
	ranges(text: string): Generator<[number, number]>;
}

/** Recover non-overlapping original offsets when default lowercasing expanded a character. */
function* mappedRanges(text: string, hay: string, query: string): Generator<[number, number]> {
	let at = hay.indexOf(query);
	if (at < 0) return;
	// Retain the full-string fold, including contextual casing (Greek final sigma),
	// and round a partial hit of an expanded character out to the whole character.
	let source = 0;
	let folded = 0;
	let sourceWidth = 0;
	let foldedWidth = 0;
	const offset = (index: number, end: boolean): number => {
		while (index >= folded + foldedWidth && source < text.length) {
			source += sourceWidth;
			folded += foldedWidth;
			sourceWidth = (text.codePointAt(source) ?? 0) > 0xffff ? 2 : 1;
			foldedWidth = text.slice(source, source + sourceWidth).toLowerCase().length;
		}
		if (sourceWidth === foldedWidth) return source + index - folded;
		return end && index > folded ? source + sourceWidth : source;
	};
	let previousEnd = 0;
	for (; at >= 0; at = hay.indexOf(query, at + query.length)) {
		const start = offset(at, false);
		// Adjacent folded matches can share one original character, for example
		// a combining-dot + i query in repeated dotted capital I characters.
		if (start < previousEnd) continue;
		previousEnd = offset(at + query.length, true);
		yield [start, previousEnd];
	}
}

/** Smart-case matching in original UTF-16 coordinates (the DOM's text offsets). */
export function createFindMatcher(query: string): FindMatcher {
	const sensitive = query !== query.toLowerCase();
	return {
		count(text: string): number {
			if (!query) return 0;
			const hay = sensitive ? text : text.toLowerCase();
			let count = 0;
			if (hay.length !== text.length) {
				for (const _ of mappedRanges(text, hay, query)) count++;
			} else {
				for (let at = hay.indexOf(query); at >= 0; at = hay.indexOf(query, at + query.length)) count++;
			}
			return count;
		},
		*ranges(text: string): Generator<[number, number]> {
			if (!query) return;
			const hay = sensitive ? text : text.toLowerCase();
			if (hay.length !== text.length) {
				yield* mappedRanges(text, hay, query);
				return;
			}
			for (let at = hay.indexOf(query); at >= 0; at = hay.indexOf(query, at + query.length)) yield [at, at + query.length];
		},
	};
}

const BLOCK = "address, article, aside, blockquote, caption, dd, details, dialog, div, dl, dt, fieldset, figcaption, figure, footer, form, h1, h2, h3, h4, h5, h6, header, hgroup, li, main, nav, ol, p, pre, section, summary, table, tbody, td, th, thead, tfoot, tr, ul";

/** Logical DOM text runs, joining inline markup without depending on layout or visibility. */
export function* findTextRuns(root: HTMLElement, omit?: string): Generator<{ text: string; nodes: Text[] }> {
	let nodes: Text[] = [];
	let text = "";
	function* boundary() {
		if (!nodes.length) return;
		yield { text, nodes };
		nodes = [];
		text = "";
	}
	function* scan(parent: Element): Generator<{ text: string; nodes: Text[] }> {
		for (let node = parent.firstChild; node; node = node.nextSibling) {
			if (node.nodeType === Node.TEXT_NODE) {
				const part = node as Text;
				if (!part.data) continue;
				nodes.push(part);
				text += part.data;
			} else if (node instanceof Element) {
				if (node.matches("br, hr") || omit && node.matches(omit)) {
					yield* boundary();
					continue;
				}
				const block = node.matches(BLOCK);
				if (block) yield* boundary();
				yield* scan(node);
				if (block) yield* boundary();
			}
		}
	}
	yield* scan(root);
	yield* boundary();
}
