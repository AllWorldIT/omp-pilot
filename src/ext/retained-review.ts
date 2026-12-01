// Copyright 2026, AllWorldIT
// SPDX-License-Identifier: MIT

import { lstatSync } from "node:fs";
import { type RetainedReview, openRetainedReview, reviewLedgerPath } from "../host/review-journal";
import { type SessionMeta, sessionDir } from "../shared/protocol";

const cache = new Map<string, { cwd: string; stamp: string; review: RetainedReview }>();

/** Read Pilot-owned evidence only. Never open or import the native journal from the extension. */
export function retainedReview(meta: Pick<SessionMeta, "id" | "cwd">): RetainedReview | undefined {
	const dir = sessionDir(meta.id);
	let stamp: string;
	try {
		const stat = lstatSync(reviewLedgerPath(dir), { bigint: true });
		if (!stat.isFile()) return;
		stamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
	} catch {
		cache.delete(meta.id);
		return;
	}
	const cached = cache.get(meta.id);
	cache.delete(meta.id);
	if (cached?.cwd === meta.cwd && cached.stamp === stamp) {
		cache.set(meta.id, cached);
		return cached.review;
	}
	const review = openRetainedReview(dir, meta.cwd);
	if (cache.size >= 24) {
		const oldest = cache.keys().next();
		if (!oldest.done) cache.delete(oldest.value);
	}
	cache.set(meta.id, { cwd: meta.cwd, stamp, review });
	return review;
}
