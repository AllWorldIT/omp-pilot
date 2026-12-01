// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { constants, type BigIntStats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { REVIEW_MAX_TEXT_BYTES, type ReviewHunk } from "../shared/review";
import { recordedRestorePlatformSupported } from "../shared/review-platform";

export interface ProjectedHunk {
	start: number;
	end: number;
	replacement: string;
}

export interface ReviewProjection {
	text: string;
	hunks: ReadonlyMap<string, ProjectedHunk>;
}

/** Rebuild one exact image from immutable slices, without matching a hunk against arbitrary live text. */
export function projectReview(before: string, after: string, hunks: readonly ReviewHunk[], restored: ReadonlySet<string>): ReviewProjection | undefined {
	const parts: string[] = [];
	const remaining = new Map<string, ProjectedHunk>();
	const seen = new Set<string>();
	let beforeEnd = 0;
	let afterEnd = 0;
	let offset = 0;
	let restoredCount = 0;
	for (const hunk of hunks) {
		const { id, beforeStart, afterStart } = hunk;
		const nextBefore = beforeStart + hunk.before.length;
		const nextAfter = afterStart + hunk.after.length;
		if (seen.has(id) || !Number.isSafeInteger(beforeStart) || !Number.isSafeInteger(afterStart) ||
			beforeStart < beforeEnd || afterStart < afterEnd || nextBefore > before.length || nextAfter > after.length ||
			(seen.size > 0 && (beforeStart === beforeEnd || afterStart === afterEnd)) || hunk.before === hunk.after ||
			!before.startsWith(hunk.before, beforeStart) || !after.startsWith(hunk.after, afterStart)) return;
		const unchanged = after.slice(afterEnd, afterStart);
		if (beforeStart - beforeEnd !== unchanged.length || !before.startsWith(unchanged, beforeEnd)) return;
		seen.add(id);
		parts.push(unchanged);
		offset += unchanged.length;
		if (restored.has(id)) {
			parts.push(hunk.before);
			offset += hunk.before.length;
			restoredCount++;
		} else {
			remaining.set(id, { start: offset, end: offset + hunk.after.length, replacement: hunk.before });
			parts.push(hunk.after);
			offset += hunk.after.length;
		}
		beforeEnd = nextBefore;
		afterEnd = nextAfter;
	}
	// A bounded differ may omit hunks entirely. The complete pair still permits a file restore.
	if (restoredCount !== restored.size || (hunks.length && before.slice(beforeEnd) !== after.slice(afterEnd))) return;
	return { text: restoredCount ? parts.join("") + after.slice(afterEnd) : after, hunks: remaining };
}

interface FileIdentity {
	dev: bigint;
	ino: bigint;
}

export interface ReviewDiskStamp {
	parent: FileIdentity;
	file: BigIntStats;
}

function sameIdentity(a: FileIdentity, b: FileIdentity): boolean {
	return a.ino > 0n && a.ino === b.ino && a.dev === b.dev;
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
	return a.isFile() && b.isFile() && sameIdentity(a, b) && a.nlink === 1n && b.nlink === 1n &&
		a.size === b.size && a.mode === b.mode && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

/** Sample a canonical regular file with bounded reads. This detects changes; it is not a filesystem lock. */
export async function verifyReviewDisk(file: string, expected: Buffer, previous?: ReviewDiskStamp): Promise<ReviewDiskStamp | undefined> {
	if (!recordedRestorePlatformSupported || !path.isAbsolute(file) || expected.length > REVIEW_MAX_TEXT_BYTES) return;
	const directory = path.dirname(file);
	try {
		if (await fs.realpath(file) !== file) return;
		const parent = await fs.lstat(directory, { bigint: true });
		const initial = await fs.lstat(file, { bigint: true });
		if (!parent.isDirectory() || !sameIdentity(parent, parent) || !initial.isFile() || initial.nlink !== 1n ||
			initial.size !== BigInt(expected.length) || (previous && (!sameIdentity(parent, previous.parent) || !sameFile(initial, previous.file)))) return;
		// lstat alone can't prevent a rename to a symlink or a pipe between the check and open.
		const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			if (!sameFile(initial, await handle.stat({ bigint: true }))) return;
			const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, expected.length + 1));
			let offset = 0;
			while (offset < expected.length) {
				const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, expected.length - offset), offset);
				if (!bytesRead || !buffer.subarray(0, bytesRead).equals(expected.subarray(offset, offset + bytesRead))) return;
				offset += bytesRead;
			}
			if ((await handle.read(buffer, 0, 1, offset)).bytesRead || !sameFile(initial, await handle.stat({ bigint: true }))) return;
			if (await fs.realpath(file) !== file || !sameIdentity(parent, await fs.lstat(directory, { bigint: true })) ||
				!sameFile(initial, await fs.lstat(file, { bigint: true }))) return;
			return { parent, file: initial };
		} finally {
			await handle.close();
		}
	} catch {
		return undefined;
	}
}
