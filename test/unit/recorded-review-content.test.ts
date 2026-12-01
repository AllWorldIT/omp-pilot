// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { projectReview, verifyReviewDisk } from "../../src/ext/recorded-review-content";
import { reviewHunks } from "../../src/shared/review";

test("successive hunk restores preserve other slices and remap exact UTF-16 offsets", () => {
	const before = ["\uFEFFhead 🎯", "  untouched ", "\told", "tail"].join("\r\n");
	const after = ["\uFEFFhead 🎯", "first insertion", "second insertion", "  untouched ", "\tnew", "tail"].join("\r\n");
	const hunks = reviewHunks(before, after);
	assert.equal(hunks.length, 2);

	for (const [first, second, intermediate] of [
		[hunks[0], hunks[1], ["\uFEFFhead 🎯", "  untouched ", "\tnew", "tail"].join("\r\n")],
		[hunks[1], hunks[0], ["\uFEFFhead 🎯", "first insertion", "second insertion", "  untouched ", "\told", "tail"].join("\r\n")],
	] as const) {
		const projection = projectReview(before, after, hunks, new Set([first.id]));
		assert.equal(projection?.text, intermediate);
		assert.ok(!projection.hunks.has(first.id));
		const remaining = projection.hunks.get(second.id);
		assert.ok(remaining);
		assert.equal(projection.text.slice(remaining.start, remaining.end), second.after);
		assert.equal(projection.text.slice(0, remaining.start) + remaining.replacement + projection.text.slice(remaining.end), before);
	}
});

test("projection validates slices, restored IDs and zero-width deletion anchors", () => {
	const before = ["head", "lost", "tail", ""].join("\n");
	const after = ["head", "tail", ""].join("\n");
	const [hunk] = reviewHunks(before, after);
	const projected = projectReview(before, after, [hunk], new Set());
	assert.deepEqual(projected?.hunks.get(hunk.id), { start: 5, end: 5, replacement: ["lost", ""].join("\n") });
	assert.equal(projectReview(before, after, [hunk], new Set([hunk.id]))?.text, before);
	assert.equal(projectReview(before, after, [{ ...hunk, afterStart: hunk.afterStart + 1 }], new Set()), undefined);
	assert.equal(projectReview(before, after, [hunk], new Set(["unrecorded"])), undefined);
});

test("on-disk review baseline rejects changed bytes, aliases and same-byte replacement", { skip: !constants.O_NOFOLLOW || !constants.O_NONBLOCK }, async t => {
	const directory = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "omp-recorded-review-"));
	t.after(() => fs.rm(directory, { recursive: true, force: true }));
	const file = path.join(directory, "file.txt");
	const bytes = Buffer.from(["\uFEFFold text", ""].join("\r\n"));
	await fs.writeFile(file, bytes);
	const stamp = await verifyReviewDisk(file, bytes);
	assert.ok(stamp);
	assert.ok(await verifyReviewDisk(file, bytes, stamp));
	assert.equal(await verifyReviewDisk(file, Buffer.from(["\uFEFFnew text", ""].join("\r\n"))), undefined);
	const alias = path.join(directory, "alias.txt");
	await fs.symlink(file, alias);
	assert.equal(await verifyReviewDisk(alias, bytes), undefined);
	const replacement = path.join(directory, "replacement.txt");
	await fs.writeFile(replacement, bytes);
	await fs.rename(replacement, file);
	assert.equal(await verifyReviewDisk(file, bytes, stamp), undefined);
	assert.ok(await verifyReviewDisk(file, bytes));
});
