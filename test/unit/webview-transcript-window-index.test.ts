// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { test } from "node:test";
import { TranscriptWindowIndex } from "../../src/webview/components/transcript/window-index";

test("appends and corrects mixed heights without changing row indexes", () => {
	const index = new TranscriptWindowIndex();
	assert.equal(index.rowAt(0), -1);
	assert.deepEqual(index.range(0, 100), { start: 0, end: 0 });
	assert.equal(index.append(10.25), 0);
	assert.equal(index.append(41.5), 1);
	assert.equal(index.append(7.75), 2);
	assert.equal(index.setHeight(0, 18.5), true);
	assert.equal(index.setHeight(0, 18.5), false);
	assert.equal(index.setHeight(1, 0), false);
	assert.equal(index.append(100), 3);

	assert.equal(index.length, 4);
	assert.equal(index.offsetAt(1), 18.5);
	assert.equal(index.offsetAt(2), 60);
	assert.equal(index.offsetAt(3), 67.75);
	assert.equal(index.totalHeight, 167.75);
	assert.equal(index.rowAt(-10), 0);
	assert.equal(index.rowAt(18.49), 0);
	assert.equal(index.rowAt(18.5), 1);
	assert.equal(index.rowAt(60), 2);
	assert.equal(index.rowAt(67.75), 3);
	assert.equal(index.rowAt(200), 3);
});

test("rebuilds logical offsets after a prepend and reorder", () => {
	const index = new TranscriptWindowIndex();
	index.reset([20, 80]);
	index.setHeight(1, 60);
	index.reset([45, 60, 20]);
	assert.equal(index.offsetAt(2), 105);
	assert.equal(index.rowAt(104), 1);
	assert.equal(index.rowAt(105), 2);
	assert.equal(index.append(20), 3);
	assert.equal(index.totalHeight, 145);
	index.reset([]);
	assert.equal(index.totalHeight, 0);
	assert.equal(index.append(12), 0);
	assert.equal(index.totalHeight, 12);
});

test("overscans intersecting rows and excludes rows starting at the bottom edge", () => {
	const index = new TranscriptWindowIndex();
	index.reset([15, 55, 20, 80, 10]);
	assert.deepEqual(index.range(15, 55, 0), { start: 1, end: 2 });
	assert.deepEqual(index.range(15, 55, 10), { start: 0, end: 3 });
	assert.deepEqual(index.range(90, 80, 0), { start: 3, end: 4 });
	assert.deepEqual(index.scrollGeometry(500, 80), { base: 0, height: 180, top: 100, logicalTop: 100 });
});

test("prioritizes visible rows under a hard mount cap", () => {
	const index = new TranscriptWindowIndex();
	index.reset(Array.from({ length: 300 }, () => 10));
	assert.deepEqual(index.range(1_000, 80, 600, 12), { start: 98, end: 110 });
	assert.deepEqual(index.range(0, 80, 600, 12), { start: 0, end: 12 });
	assert.deepEqual(index.range(1_000, 800, 600, 12), { start: 100, end: 112 });
	const { start, end } = index.range(1_200, 800, 50_000);
	assert.equal(end - start, 160);
	assert.ok(start <= 120 && end >= 200);
});

test("rebases long transcripts without scaling scroll deltas or losing either endpoint", () => {
	const index = new TranscriptWindowIndex();
	index.reset(Array.from({ length: 12 }, () => 3_000_000));
	const viewport = 600;
	const middle = index.scrollGeometry(18_000_000, viewport);
	assert.ok(middle.height <= 8_000_000);
	assert.equal(middle.base + middle.top, 18_000_000);

	const nearby = index.scrollGeometry(middle.logicalTop + 125, viewport, middle.base);
	assert.equal(nearby.base, middle.base);
	assert.equal(nearby.top, middle.top + 125);

	const nearEdge = middle.base + middle.height - viewport - 10;
	const rebased = index.scrollGeometry(nearEdge, viewport, middle.base);
	assert.ok(rebased.base > middle.base);
	assert.equal(rebased.base + rebased.top, nearEdge);
	assert.ok(rebased.top >= 0 && rebased.top <= rebased.height - viewport);

	const tail = index.scrollGeometry(index.totalHeight, viewport, rebased.base);
	assert.equal(tail.base + tail.height, index.totalHeight);
	assert.equal(tail.top, tail.height - viewport);
	assert.equal(tail.logicalTop, index.totalHeight - viewport);
	index.append(1_000_000);
	const grew = index.scrollGeometry(index.totalHeight, viewport, tail.base);
	assert.equal(grew.base + grew.height, index.totalHeight);
	assert.equal(grew.top, grew.height - viewport);

	const head = index.scrollGeometry(0, viewport, grew.base);
	assert.equal(head.base, 0);
	assert.equal(head.top, 0);
});
