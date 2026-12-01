// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

export const REVIEW_MAX_TEXT_BYTES = 8 * 1024 * 1024;

export interface ReviewSnapshot {
	revision: number;
	status: "empty" | "ready" | "unavailable" | "unsupported";
	/** Retained evidence is inspectable, but the source stream is no longer continuous. */
	gap: boolean;
	/** More input remains, including a possibly unfinished final row. */
	pending: boolean;
	/** Oldest to newest, by source position rather than reported timestamp. */
	entries: ReviewEntry[];
}

export interface ReviewEntry {
	id: string;
	/** Canonical absolute path in the bound checkout. */
	path: string;
	tool: string;
	timestamp: number;
	agent: string;
	parent?: string;
	latest: boolean;
	available: boolean;
	/** Evidence-level eligibility only; does not authorize an editor change. */
	eligible: boolean;
	reviewed: boolean;
	reviewedHunks: string[];
	reason?: string;
}

export interface ReviewPair {
	/** null represents known absence, not an empty or missing snapshot. */
	before: string | null;
	after: string | null;
	hunks: ReviewHunk[];
}

export interface ReviewHunk {
	/** Versioned ordinal scoped to the enclosing immutable entry. */
	id: string;
	/** Zero-based UTF-16 offsets into the exact recorded strings. */
	beforeStart: number;
	afterStart: number;
	before: string;
	after: string;
}

const MAX_LINES = 65_536;
const MAX_DIFF_CELLS = 1_000_000;

function lines(text: string): { values: string[]; offsets: number[] } | undefined {
	const values: string[] = [];
	const offsets = [0];
	for (let start = 0; start < text.length;) {
		if (values.length === MAX_LINES) return;
		const newline = text.indexOf("\n", start);
		const end = newline < 0 ? text.length : newline + 1;
		values.push(text.slice(start, end));
		offsets.push(end);
		start = end;
	}
	return { values, offsets };
}

/** Return disjoint, exact line changes. Over-budget diffs remain available as whole pairs. */
export function reviewHunks(before: string | null, after: string | null): ReviewHunk[] {
	if (before === null || after === null || before === after) return [];
	const oldLines = lines(before);
	const newLines = lines(after);
	if (!oldLines || !newLines) return [];
	const a = oldLines.values;
	const b = newLines.values;
	let start = 0;
	let aEnd = a.length;
	let bEnd = b.length;
	while (start < aEnd && start < bEnd && a[start] === b[start]) start++;
	while (aEnd > start && bEnd > start && a[aEnd - 1] === b[bEnd - 1]) { aEnd--; bEnd--; }
	const width = bEnd - start + 1;
	const cells = (aEnd - start + 1) * width;
	if (cells > MAX_DIFF_CELLS) return [];

	// Longest common subsequence, with a stable tie-break, over just the changed middle.
	const table = new Uint32Array(cells);
	const index = (i: number, j: number): number => (i - start) * width + j - start;
	for (let i = aEnd - 1; i >= start; i--) {
		for (let j = bEnd - 1; j >= start; j--) {
			table[index(i, j)] = a[i] === b[j] ? 1 + table[index(i + 1, j + 1)] : Math.max(table[index(i + 1, j)], table[index(i, j + 1)]);
		}
	}
	const hunks: ReviewHunk[] = [];
	for (let i = start, j = start; i < aEnd || j < bEnd;) {
		if (i < aEnd && j < bEnd && a[i] === b[j]) { i++; j++; continue; }
		const beforeStart = oldLines.offsets[i];
		const afterStart = newLines.offsets[j];
		do {
			if (j === bEnd || (i < aEnd && table[index(i + 1, j)] >= table[index(i, j + 1)])) i++;
			else j++;
		} while ((i < aEnd || j < bEnd) && !(i < aEnd && j < bEnd && a[i] === b[j]));
		hunks.push({
			id: `v1:${hunks.length}`,
			beforeStart,
			afterStart,
			before: before.slice(beforeStart, oldLines.offsets[i]),
			after: after.slice(afterStart, newLines.offsets[j]),
		});
	}
	return hunks;
}
