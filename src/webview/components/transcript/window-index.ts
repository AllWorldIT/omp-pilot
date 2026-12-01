// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

// Stay well below Chromium's maximum layout extent, even with viewport chrome.
const MAX_PHYSICAL_HEIGHT = 8_000_000;

function lowBit(index: number): number {
	return (index & -index) >>> 0;
}

function highBit(index: number): number {
	return (1 << (31 - Math.clz32(index))) >>> 0;
}

export interface TranscriptWindowRange {
	start: number;
	/** Exclusive. */
	end: number;
}

export interface TranscriptScrollGeometry {
	/** Logical offset at physical scroll position zero. */
	base: number;
	height: number;
	top: number;
	logicalTop: number;
}

/** Mixed-height coordinates for an ordered transcript. Row identity belongs to its caller. */
export class TranscriptWindowIndex {
	private readonly heights: number[] = [];
	// One-based Fenwick tree: each slot sums its right-aligned power-of-two block.
	private readonly sums = [0];

	get length(): number {
		return this.heights.length;
	}

	get totalHeight(): number {
		return this.offsetAt(this.length);
	}

	/** Append a finite, positive height and return its row index. Amortized O(1). */
	append(height: number): number {
		if (!Number.isFinite(height) || height <= 0) throw new RangeError("Expected a positive transcript row height");
		const end = this.heights.push(height);
		const start = end - lowBit(end);
		let sum = height;
		for (let i = end - 1; i > start; i -= lowBit(i)) sum += this.sums[i];
		this.sums.push(sum);
		return end - 1;
	}

	/** Replace all heights in their new order, e.g. for a prepend. O(n). */
	reset(heights: Iterable<number>): void {
		this.heights.length = 0;
		this.sums.length = 1;
		for (const height of heights) this.append(height);
	}

	/** Correct a row in O(log n). Ignore unchanged, missing, or nonpositive measurements. */
	setHeight(index: number, height: number): boolean {
		const previous = this.heights[index];
		if (previous === undefined || height === previous || !Number.isFinite(height) || height <= 0) return false;
		this.heights[index] = height;
		const delta = height - previous;
		for (let i = index + 1; i <= this.length; i += lowBit(i)) this.sums[i] += delta;
		return true;
	}

	/** Get a row's logical top, or the transcript height at index `length`. */
	offsetAt(index: number): number {
		let offset = 0;
		let end = 0;
		for (let rest = Math.trunc(Math.min(index, this.length)); rest > 0;) {
			const step = highBit(rest);
			end += step;
			// Add blocks left to right, matching rowAt even at fractional boundaries.
			offset += this.sums[end];
			rest -= step;
		}
		return offset;
	}

	/** Find the containing row in O(log n), clamping to the transcript ends; -1 if empty. */
	rowAt(offset: number): number {
		if (this.length === 0) return -1;
		return Math.min(this.length - 1, this.prefixRows(offset, true));
	}

	/** Select intersecting rows plus pixel overscan. When capped, prioritize visible rows. */
	range(logicalTop: number, viewportHeight: number, overscan = 600, maxRows = 160): TranscriptWindowRange {
		const cap = Math.max(0, Math.floor(maxRows));
		if (this.length === 0 || cap === 0) return { start: 0, end: 0 };
		const viewport = Math.max(0, viewportHeight);
		const top = Math.max(0, Math.min(logicalTop, this.totalHeight - viewport));
		const bottom = top + viewport;
		const buffer = Math.max(0, overscan);
		const start = this.rowAt(top - buffer);
		const end = Math.max(start + 1, this.endAt(bottom + buffer));
		if (end - start <= cap) return { start, end };

		const first = this.rowAt(top);
		const last = Math.max(first + 1, this.endAt(bottom));
		const spare = cap - (last - first);
		if (spare <= 0) return { start: first, end: first + cap };

		// Split the spare slots, giving either side whatever the other cannot use.
		const before = Math.min(first - start, Math.max(Math.floor(spare / 2), spare - (end - last)));
		return { start: first - before, end: last + Math.min(end - last, spare - before) };
	}

	/** Keep a bounded physical scroll band at 1:1 scale. Decode a scroll event as `previousBase + scrollTop`. */
	scrollGeometry(logicalTop: number, viewportHeight: number, previousBase = 0): TranscriptScrollGeometry {
		const total = this.totalHeight;
		const viewport = Math.max(0, viewportHeight);
		const height = Math.min(total, MAX_PHYSICAL_HEIGHT);
		const limit = Math.max(0, height - viewport);
		const maxBase = total - height;
		logicalTop = Math.max(0, Math.min(logicalTop, total - viewport));
		let base = Math.max(0, Math.min(previousBase, maxBase));
		const top = logicalTop - base;
		const margin = limit / 4;
		// Leave the band alone for ordinary scrolling. Recenter near an artificial
		// edge, but preserve the real head and tail when they are in reach.
		if ((base > 0 && top < margin) || (base < maxBase && top > limit - margin)) {
			base = Math.max(0, Math.min(logicalTop - limit / 2, maxBase));
		}
		return { base, height, top: logicalTop - base, logicalTop };
	}

	private endAt(offset: number): number {
		return Math.min(this.length, this.prefixRows(offset, false) + 1);
	}

	private prefixRows(offset: number, inclusive: boolean): number {
		let rows = 0;
		let height = 0;
		for (let step = highBit(this.length); step > 0; step >>>= 1) {
			const next = rows + step;
			if (next > this.length) continue;
			const candidate = height + this.sums[next];
			if (inclusive ? candidate <= offset : candidate < offset) {
				rows = next;
				height = candidate;
			}
		}
		return rows;
	}
}
